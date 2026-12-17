import crypto from "node:crypto";
import { Router, type Response } from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  DeviceApproveSchema,
  DeviceCodeRequestSchema,
  DeviceTokenRequestSchema,
  ErrorCode,
  LoginSchema,
  RegisterSchema,
  scopesForRole,
  VerifyEmailSchema,
  type Role,
} from "@instantdev/shared";
import { getEnv } from "../config/env.js";
import {
  DeviceCodeModel,
  DeviceModel,
  MembershipModel,
  OrgModel,
  PolicyModel,
  SessionModel,
  TeamModel,
  UserModel,
} from "../db/models.js";
import {
  generateTotpSecret,
  generateUserCode,
  hashPassword,
  randomTokenHex,
  sha256Hex,
  signAccessJwt,
  verifyPassword,
  verifyTotp,
} from "../lib/crypto.js";
import { recordAudit } from "../lib/audit.js";
import type { RedisLike } from "../lib/redis.js";
import { requireAuth } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { requirePermission } from "../middleware/rbac.js";
import { createRateLimiter } from "../middleware/rateLimit.js";
import { validateBody } from "../middleware/validate.js";

function setAuthCookies(
  res: Response,
  accessToken: string,
  refreshToken: string,
  csrfToken: string
) {
  const env = getEnv();
  const isProd = env.NODE_ENV === "production";
  res.cookie("at", accessToken, {
    httpOnly: true,
    secure: isProd,
    sameSite: "lax",
    maxAge: 15 * 60 * 1000,
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
  });
  res.cookie("rt", refreshToken, {
    httpOnly: true,
    secure: isProd,
    sameSite: "lax",
    path: "/v1/auth",
    maxAge: 30 * 24 * 60 * 60 * 1000,
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
  });
  res.cookie("csrf", csrfToken, {
    httpOnly: false,
    secure: isProd,
    sameSite: "lax",
    maxAge: 30 * 24 * 60 * 60 * 1000,
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
  });
}

function generateRecoveryCodes(count = 6): string[] {
  return Array.from({ length: count }, () => {
    const raw = crypto.randomBytes(4).toString("hex").toUpperCase();
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
  });
}

function consumeRecoveryCode(
  hashes: string[] | undefined,
  code: string
): { matched: boolean; remaining: string[] } {
  if (!hashes || hashes.length === 0) return { matched: false, remaining: [] };
  const normalized = code.trim().toUpperCase();
  const targetHash = sha256Hex(normalized);
  const idx = hashes.indexOf(targetHash);
  if (idx === -1) return { matched: false, remaining: hashes };
  const remaining = hashes.slice(0, idx).concat(hashes.slice(idx + 1));
  return { matched: true, remaining };
}

type OidcProviderConfig = {
  clientId: string;
  clientSecret: string;
  authUrl: string;
  tokenUrl: string;
  jwksUrl: string;
  issuers: string[];
};

function getOidcConfig(provider: string): OidcProviderConfig | null {
  const env = getEnv();
  if (provider === "google" && env.OIDC_GOOGLE_CLIENT_ID && env.OIDC_GOOGLE_CLIENT_SECRET) {
    return {
      clientId: env.OIDC_GOOGLE_CLIENT_ID,
      clientSecret: env.OIDC_GOOGLE_CLIENT_SECRET,
      authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      jwksUrl: "https://www.googleapis.com/oauth2/v3/certs",
      issuers: ["https://accounts.google.com", "accounts.google.com"],
    };
  }
  if (provider === "microsoft" && env.OIDC_MICROSOFT_CLIENT_ID && env.OIDC_MICROSOFT_CLIENT_SECRET) {
    const tenant = env.OIDC_MICROSOFT_TENANT || "common";
    return {
      clientId: env.OIDC_MICROSOFT_CLIENT_ID,
      clientSecret: env.OIDC_MICROSOFT_CLIENT_SECRET,
      authUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
      tokenUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
      jwksUrl: `https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`,
      issuers: [`https://login.microsoftonline.com/${tenant}/v2.0`],
    };
  }
  return null;
}

export function createAuthRouter(redis: RedisLike): Router {
  const router = Router();
  const loginLimiter = createRateLimiter(redis, {
    prefix: "login",
    max: 5,
    windowSeconds: 60,
    keyFn: (req) => `${req.ip}:${String((req.body as { email?: string })?.email ?? "")}`,
  });

  router.post("/register", validateBody(RegisterSchema), async (req, res, next) => {
    try {
      const { email, password, name, orgName } = req.body;
      const existing = await UserModel.findOne({ email: email.toLowerCase() }).lean();
      if (existing) {
        throw new AppError(409, ErrorCode.CONFLICT, "Email already registered");
      }

      const passwordHash = await hashPassword(password);
      const verifyToken = randomTokenHex(24);
      const user = await UserModel.create({
        email: email.toLowerCase(),
        name,
        passwordHash,
        emailVerified: false,
        emailVerifyTokenHash: sha256Hex(verifyToken),
      });

      const baseSlug = (orgName ?? `${name}-org`)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "org";
      const slug = `${baseSlug}-${randomTokenHex(3)}`;

      const org = await OrgModel.create({
        name: orgName ?? `${name}'s Org`,
        slug,
      });

      await MembershipModel.create({
        orgId: org._id,
        userId: user._id,
        role: "owner",
        teamIds: [],
      });

      await TeamModel.create({
        orgId: org._id,
        name: "Default",
      });

      await PolicyModel.create({
        orgId: org._id,
        scope: "org",
        version: 1,
        rules: {
          allowedModels: [
            "claude-sonnet-4-20250514",
            "antigravity-coding-1",
            "gemini-2.5-flash",
            "gemini-2.5-pro",
            "gemini-*",
            "local-*",
          ],
          allowedTools: ["read", "edit", "test"],
          writePathAllowlist: ["**/*"],
          writePathDenylist: [".env*", "**/*.pem", "**/*.key", ".git/**"],
          requireApprovalFor: ["migration", "dependency_add", "git_push", "deploy", "policy_change"],
          maxTokensPerPrompt: 100_000,
          maxCostUsdPerTask: 25,
          allowResponseCache: true,
          taskRoutingRules: [],
        },
      });

      const env = getEnv();
      const scopes = scopesForRole("owner");
      const accessToken = await signAccessJwt(
        {
          sub: String(user._id),
          orgId: String(org._id),
          role: "owner",
          scopes,
          kind: "web",
        },
        env.JWT_KID
      );
      const refreshToken = randomTokenHex(32);
      const familyId = randomTokenHex(16);
      await SessionModel.create({
        userId: user._id,
        orgId: org._id,
        familyId,
        tokenHash: sha256Hex(refreshToken),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      });

      const csrfToken = randomTokenHex(16);
      setAuthCookies(res, accessToken, refreshToken, csrfToken);

      await recordAudit({
        orgId: String(org._id),
        actor: String(user._id),
        action: "auth.register",
        resource: `user:${user._id}`,
        ...(req.ip ? { ip: req.ip } : {}),
        outcome: "success",
      });

      res.status(201).json({
        user: { id: String(user._id), email: user.email, name: user.name, emailVerified: false },
        org: { id: String(org._id), name: org.name, slug: org.slug },
        role: "owner",
        csrfToken,
        ...(env.NODE_ENV !== "production" ? { verifyToken } : {}),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/verify-email", validateBody(VerifyEmailSchema), async (req, res, next) => {
    try {
      const tokenHash = sha256Hex(req.body.token);
      const user = await UserModel.findOneAndUpdate(
        { emailVerifyTokenHash: tokenHash },
        { $set: { emailVerified: true }, $unset: { emailVerifyTokenHash: 1 } },
        { new: true }
      );
      if (!user) {
        throw new AppError(400, ErrorCode.VALIDATION_ERROR, "Invalid verification token");
      }
      res.json({ verified: true });
    } catch (err) {
      next(err);
    }
  });

  router.post("/login", loginLimiter, validateBody(LoginSchema), async (req, res, next) => {
    try {
      const { email, password, totpCode } = req.body;
      const user = await UserModel.findOne({ email: email.toLowerCase() });
      if (!user || !(await verifyPassword(password, user.passwordHash))) {
        throw new AppError(401, ErrorCode.AUTH_INVALID_CREDENTIALS, "Invalid email or password");
      }
      if (user.mfa?.enabled) {
        const code = String(totpCode ?? "").trim();
        const validTotp = Boolean(code && user.mfa.secret && verifyTotp(user.mfa.secret, code));
        if (!validTotp) {
          const rec = code
            ? consumeRecoveryCode(user.mfa.recoveryCodeHashes, code)
            : { matched: false, remaining: [] };
          if (!rec.matched) {
            throw new AppError(401, ErrorCode.AUTH_MFA_REQUIRED, "Valid TOTP or recovery code required");
          }
          user.mfa.recoveryCodeHashes = rec.remaining;
          await user.save();
        }
      }

      const membership = await MembershipModel.findOne({ userId: user._id }).lean();
      if (!membership) {
        throw new AppError(403, ErrorCode.RBAC_FORBIDDEN, "User has no organization membership");
      }

      const env = getEnv();
      const role = membership.role as Role;
      const scopes = scopesForRole(role);
      const accessToken = await signAccessJwt(
        {
          sub: String(user._id),
          orgId: String(membership.orgId),
          role,
          scopes,
          kind: "web",
        },
        env.JWT_KID
      );
      const refreshToken = randomTokenHex(32);
      const familyId = randomTokenHex(16);
      await SessionModel.create({
        userId: user._id,
        orgId: membership.orgId,
        familyId,
        tokenHash: sha256Hex(refreshToken),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      });

      const csrfToken = randomTokenHex(16);
      setAuthCookies(res, accessToken, refreshToken, csrfToken);

      await recordAudit({
        orgId: String(membership.orgId),
        actor: String(user._id),
        action: "auth.login",
        resource: `user:${user._id}`,
        ...(req.ip ? { ip: req.ip } : {}),
        outcome: "success",
      });

      res.json({
        user: {
          id: String(user._id),
          email: user.email,
          name: user.name,
          orgId: String(membership.orgId),
          role,
        },
        csrfToken,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/refresh", async (req, res, next) => {
    try {
      const rt = (req.cookies?.rt as string | undefined) ?? (req.body as { refreshToken?: string })?.refreshToken;
      if (!rt) {
        throw new AppError(401, ErrorCode.AUTH_REQUIRED, "Refresh token missing");
      }
      const tokenHash = sha256Hex(rt);
      const session = await SessionModel.findOne({ tokenHash });
      if (!session || session.revokedAt || session.expiresAt < new Date()) {
        throw new AppError(401, ErrorCode.AUTH_TOKEN_EXPIRED, "Invalid or expired refresh token");
      }

      // Refresh token reuse detection
      if (session.usedAt) {
        await SessionModel.updateMany(
          { familyId: session.familyId },
          { $set: { revokedAt: new Date() } }
        );
        await recordAudit({
          orgId: String(session.orgId),
          actor: String(session.userId),
          action: "auth.refresh_reuse_detected",
          resource: `family:${session.familyId}`,
          ...(req.ip ? { ip: req.ip } : {}),
          outcome: "deny",
        });
        throw new AppError(
          401,
          ErrorCode.AUTH_TOKEN_REUSE,
          "Refresh token reuse detected; session family revoked"
        );
      }

      session.usedAt = new Date();
      await session.save();

      const membership = await MembershipModel.findOne({
        userId: session.userId,
        orgId: session.orgId,
      }).lean();
      if (!membership) {
        throw new AppError(403, ErrorCode.RBAC_FORBIDDEN, "Membership not found");
      }

      if (session.deviceId) {
        const dev = await DeviceModel.findOne({ _id: session.deviceId, orgId: session.orgId }).lean();
        if (!dev || dev.revokedAt) {
          throw new AppError(401, ErrorCode.AUTH_DEVICE_REVOKED, "Device revoked. Run instantdev login");
        }
      }

      const env = getEnv();
      const role = membership.role as Role;
      const scopes = scopesForRole(role);
      const accessToken = await signAccessJwt(
        {
          sub: String(session.userId),
          orgId: String(session.orgId),
          role,
          scopes,
          ...(session.deviceId ? { deviceId: String(session.deviceId) } : {}),
          kind: session.deviceId ? "cli" : "web",
        },
        env.JWT_KID
      );
      const nextRefreshToken = randomTokenHex(32);
      await SessionModel.create({
        userId: session.userId,
        orgId: session.orgId,
        familyId: session.familyId,
        tokenHash: sha256Hex(nextRefreshToken),
        deviceId: session.deviceId,
        expiresAt: new Date(
          Date.now() + (session.deviceId ? 60 : 30) * 24 * 60 * 60 * 1000
        ),
      });

      if (session.deviceId) {
        res.json({ accessToken, refreshToken: nextRefreshToken, expiresIn: 900 });
        return;
      }

      const csrfToken = randomTokenHex(16);
      setAuthCookies(res, accessToken, nextRefreshToken, csrfToken);
      res.json({ refreshed: true, csrfToken });
    } catch (err) {
      next(err);
    }
  });

  router.post("/logout", async (req, res, next) => {
    try {
      const rt = (req.cookies?.rt as string | undefined) ?? (req.body as { refreshToken?: string })?.refreshToken;
      if (rt) {
        const session = await SessionModel.findOne({ tokenHash: sha256Hex(rt) });
        if (session) {
          await SessionModel.updateMany(
            { familyId: session.familyId },
            { $set: { revokedAt: new Date() } }
          );
        }
      }
      res.clearCookie("at");
      res.clearCookie("rt", { path: "/v1/auth" });
      res.clearCookie("csrf");
      res.json({ loggedOut: true });
    } catch (err) {
      next(err);
    }
  });

  router.get("/me", requireAuth, async (req, res, next) => {
    try {
      const user = await UserModel.findById(req.auth!.userId).lean();
      const org = await OrgModel.findById(req.auth!.orgId).lean();
      res.json({
        user: user
          ? {
              id: String(user._id),
              email: user.email,
              name: user.name,
              mfaEnabled: Boolean(user.mfa?.enabled),
            }
          : null,
        org: org ? { id: String(org._id), name: org.name, slug: org.slug } : null,
        role: req.auth!.role,
        scopes: req.auth!.scopes,
        deviceId: req.auth!.deviceId ?? null,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/mfa/setup", requireAuth, async (req, res, next) => {
    try {
      const user = await UserModel.findById(req.auth!.userId);
      if (!user) throw new AppError(404, ErrorCode.NOT_FOUND, "User not found");
      const { secret, uri } = generateTotpSecret(user.email);
      user.mfa = { enabled: false, secret };
      await user.save();
      res.json({ secret, uri });
    } catch (err) {
      next(err);
    }
  });

  router.post("/mfa/enable", requireAuth, async (req, res, next) => {
    try {
      const code = String((req.body as { code?: string })?.code ?? "");
      const user = await UserModel.findById(req.auth!.userId);
      if (!user?.mfa?.secret || !verifyTotp(user.mfa.secret, code)) {
        throw new AppError(400, ErrorCode.VALIDATION_ERROR, "Invalid TOTP code");
      }
      const recoveryCodes = generateRecoveryCodes(6);
      user.mfa.enabled = true;
      user.mfa.recoveryCodeHashes = recoveryCodes.map((c) => sha256Hex(c));
      await user.save();
      res.json({ mfaEnabled: true, recoveryCodes });
    } catch (err) {
      next(err);
    }
  });

  router.post("/mfa/disable", requireAuth, async (req, res, next) => {
    try {
      const code = String((req.body as { code?: string })?.code ?? "").trim();
      const user = await UserModel.findById(req.auth!.userId);
      if (!user?.mfa?.enabled) {
        throw new AppError(400, ErrorCode.VALIDATION_ERROR, "MFA is not enabled");
      }
      const validTotp = Boolean(code && user.mfa.secret && verifyTotp(user.mfa.secret, code));
      const rec = consumeRecoveryCode(user.mfa.recoveryCodeHashes, code);
      if (!validTotp && !rec.matched) {
        throw new AppError(401, ErrorCode.AUTH_MFA_REQUIRED, "Valid TOTP or recovery code required");
      }
      user.mfa = { enabled: false, secret: undefined, recoveryCodeHashes: [] };
      await user.save();

      await recordAudit({
        orgId: req.auth!.orgId,
        actor: req.auth!.userId,
        action: "auth.mfa_disabled",
        resource: `user:${String(user._id)}`,
        ...(req.ip ? { ip: req.ip } : {}),
        outcome: "success",
      });
      res.json({ mfaEnabled: false });
    } catch (err) {
      next(err);
    }
  });

  // Org lockout recovery (N-006): org admin/owner resets MFA & unlocks a member
  router.post(
    "/mfa/org-recovery",
    requireAuth,
    requirePermission("team:manage_members"),
    async (req, res, next) => {
      try {
        const targetUserId = String((req.body as { userId?: string })?.userId ?? "").trim();
        if (!targetUserId) {
          throw new AppError(400, ErrorCode.VALIDATION_ERROR, "userId is required");
        }
        const membership = await MembershipModel.findOne({
          orgId: req.auth!.orgId,
          userId: targetUserId,
        }).lean();
        if (!membership) {
          throw new AppError(404, ErrorCode.NOT_FOUND, "Member not found in this organization");
        }
        const targetUser = await UserModel.findById(targetUserId);
        if (!targetUser) {
          throw new AppError(404, ErrorCode.NOT_FOUND, "User not found");
        }
        targetUser.mfa = { enabled: false, secret: undefined, recoveryCodeHashes: [] };
        if (targetUser.status === "locked") {
          targetUser.status = "active";
        }
        await targetUser.save();

        await recordAudit({
          orgId: req.auth!.orgId,
          actor: req.auth!.userId,
          action: "auth.org_lockout_recovery",
          resource: `user:${targetUserId}`,
          ...(req.ip ? { ip: req.ip } : {}),
          outcome: "success",
        });

        res.json({ recovered: true, userId: targetUserId, mfaEnabled: false });
      } catch (err) {
        next(err);
      }
    }
  );

  // OIDC Authorization Code + PKCE SSO (Google & Microsoft)
  router.get("/oidc/providers", (_req, res) => {
    const env = getEnv();
    res.json({
      google: Boolean(env.OIDC_GOOGLE_CLIENT_ID && env.OIDC_GOOGLE_CLIENT_SECRET),
      microsoft: Boolean(env.OIDC_MICROSOFT_CLIENT_ID && env.OIDC_MICROSOFT_CLIENT_SECRET),
    });
  });

  router.get("/oidc/:provider/start", async (req, res, next) => {
    try {
      const provider = req.params.provider;
      const cfg = getOidcConfig(provider);
      if (!cfg) {
        throw new AppError(
          400,
          ErrorCode.VALIDATION_ERROR,
          `OIDC provider '${provider}' is not configured on the server`
        );
      }
      const env = getEnv();
      const state = randomTokenHex(24);
      const codeVerifier = crypto.randomBytes(32).toString("base64url");
      const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");

      await redis.set(
        `oidc:state:${state}`,
        JSON.stringify({ provider, codeVerifier }),
        "EX",
        600
      );

      const redirectUri = `${env.API_URL}/v1/auth/oidc/${provider}/callback`;
      const url = new URL(cfg.authUrl);
      url.searchParams.set("client_id", cfg.clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", "openid email profile");
      url.searchParams.set("state", state);
      url.searchParams.set("code_challenge", codeChallenge);
      url.searchParams.set("code_challenge_method", "S256");

      res.redirect(302, url.toString());
    } catch (err) {
      next(err);
    }
  });

  router.get("/oidc/:provider/callback", async (req, res, next) => {
    try {
      const provider = req.params.provider;
      const cfg = getOidcConfig(provider);
      if (!cfg) {
        throw new AppError(400, ErrorCode.VALIDATION_ERROR, `OIDC provider '${provider}' not configured`);
      }
      const code = typeof req.query.code === "string" ? req.query.code : "";
      const state = typeof req.query.state === "string" ? req.query.state : "";
      if (!code || !state) {
        throw new AppError(400, ErrorCode.VALIDATION_ERROR, "Missing OIDC code or state");
      }

      const rawState = await redis.get(`oidc:state:${state}`);
      await redis.set(`oidc:state:${state}`, "", "EX", 1);
      if (!rawState) {
        throw new AppError(400, ErrorCode.VALIDATION_ERROR, "Invalid or expired OIDC state");
      }
      const parsedState = JSON.parse(rawState) as { provider: string; codeVerifier: string };
      if (parsedState.provider !== provider) {
        throw new AppError(400, ErrorCode.VALIDATION_ERROR, "OIDC provider mismatch");
      }

      const env = getEnv();
      const redirectUri = `${env.API_URL}/v1/auth/oidc/${provider}/callback`;
      const tokenRes = await fetch(cfg.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          code_verifier: parsedState.codeVerifier,
        }),
      });
      if (!tokenRes.ok) {
        throw new AppError(401, ErrorCode.AUTH_INVALID_CREDENTIALS, "OIDC token exchange failed");
      }
      const tokenData = (await tokenRes.json()) as { id_token?: string };
      if (!tokenData.id_token) {
        throw new AppError(401, ErrorCode.AUTH_INVALID_CREDENTIALS, "OIDC response missing id_token");
      }

      const jwks = createRemoteJWKSet(new URL(cfg.jwksUrl));
      const verified = await jwtVerify(tokenData.id_token, jwks, {
        audience: cfg.clientId,
      });
      const sub = String(verified.payload.sub ?? "");
      const email = String(verified.payload.email ?? "").toLowerCase();
      const name = String(verified.payload.name ?? (email.split("@")[0] || "SSO User"));
      if (!sub || !email) {
        throw new AppError(401, ErrorCode.AUTH_INVALID_CREDENTIALS, "OIDC id_token missing sub/email");
      }

      let user = await UserModel.findOne({
        $or: [{ "oidcSubjects.provider": provider, "oidcSubjects.sub": sub }, { email }],
      });
      if (!user) {
        user = await UserModel.create({
          email,
          name,
          passwordHash: await hashPassword(randomTokenHex(24)),
          emailVerified: true,
          oidcSubjects: [{ provider, sub }],
        });
        const orgSlug = `${email.split("@")[0]!.replace(/[^a-z0-9-]/g, "-")}-${randomTokenHex(3)}`;
        const org = await OrgModel.create({ name: `${name}'s Org`, slug: orgSlug });
        await MembershipModel.create({ orgId: org._id, userId: user._id, role: "owner" });
        await TeamModel.create({ orgId: org._id, name: "Default Team" });
        await PolicyModel.create({
          orgId: org._id,
          scope: "org",
          rules: {
            allowedModels: ["claude-sonnet-4-20250514", "antigravity-coding-1", "gemini-*", "local-*"],
            allowedTools: ["read", "edit", "test"],
            writePathAllowlist: ["**/*"],
            writePathDenylist: [".env*", "**/*.pem", "**/*.key", ".git/**"],
            requireApprovalFor: ["migration", "dependency_add", "git_push", "deploy", "policy_change"],
            maxTokensPerPrompt: 100_000,
            maxCostUsdPerTask: 25,
            allowResponseCache: true,
          },
          version: 1,
        });
      } else if (!user.oidcSubjects?.some((s: { provider?: string; sub?: string }) => s.provider === provider && s.sub === sub)) {
        user.oidcSubjects = [...(user.oidcSubjects ?? []), { provider, sub }];
        await user.save();
      }

      const membership = await MembershipModel.findOne({ userId: user._id }).lean();
      if (!membership) {
        throw new AppError(403, ErrorCode.RBAC_FORBIDDEN, "User has no organization membership");
      }

      const role = membership.role as Role;
      const scopes = scopesForRole(role);
      const accessToken = await signAccessJwt(
        {
          sub: String(user._id),
          orgId: String(membership.orgId),
          role,
          scopes,
          kind: "web",
        },
        env.JWT_KID
      );
      const refreshToken = randomTokenHex(32);
      await SessionModel.create({
        userId: user._id,
        orgId: membership.orgId,
        familyId: randomTokenHex(16),
        tokenHash: sha256Hex(refreshToken),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      });
      setAuthCookies(res, accessToken, refreshToken, randomTokenHex(16));

      await recordAudit({
        orgId: String(membership.orgId),
        actor: String(user._id),
        action: "auth.oidc_login",
        resource: `oidc:${provider}`,
        ...(req.ip ? { ip: req.ip } : {}),
        outcome: "success",
      });

      res.redirect(302, `${env.APP_URL}/`);
    } catch (err) {
      next(err);
    }
  });

  // OAuth 2.0 Device Authorization Grant (RFC 8628)
  router.post("/device/code", validateBody(DeviceCodeRequestSchema), async (req, res, next) => {
    try {
      const env = getEnv();
      const deviceCode = randomTokenHex(32);
      const userCode = generateUserCode();
      await DeviceCodeModel.create({
        codeHash: sha256Hex(deviceCode),
        userCode,
        deviceName: req.body.deviceName,
        os: req.body.os,
        status: "pending",
        expiresAt: new Date(Date.now() + 600 * 1000),
      });
      res.json({
        deviceCode,
        userCode,
        verificationUri: `${env.APP_URL}/device`,
        expiresIn: 600,
        interval: 5,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/device/approve", requireAuth, validateBody(DeviceApproveSchema), async (req, res, next) => {
    try {
      const { userCode, approve } = req.body;
      const dc = await DeviceCodeModel.findOne({
        userCode: userCode.toUpperCase(),
        status: "pending",
      });
      if (!dc || dc.expiresAt < new Date()) {
        throw new AppError(404, ErrorCode.NOT_FOUND, "Device code not found or expired");
      }
      if (!approve) {
        dc.status = "denied";
        await dc.save();
        res.json({ status: "denied" });
        return;
      }

      const device = await DeviceModel.create({
        orgId: req.auth!.orgId,
        userId: req.auth!.userId,
        name: dc.deviceName,
        os: dc.os,
        lastSeenAt: new Date(),
      });

      dc.userId = req.auth!.userId as unknown as typeof dc.userId;
      dc.orgId = req.auth!.orgId as unknown as typeof dc.orgId;
      dc.deviceId = device._id;
      dc.status = "approved";
      await dc.save();

      await recordAudit({
        orgId: req.auth!.orgId,
        actor: req.auth!.userId,
        action: "auth.device_approved",
        resource: `device:${device._id}`,
        ...(req.ip ? { ip: req.ip } : {}),
        outcome: "success",
      });

      res.json({ status: "approved", deviceId: String(device._id) });
    } catch (err) {
      next(err);
    }
  });

  router.post("/device/token", validateBody(DeviceTokenRequestSchema), async (req, res, next) => {
    try {
      const dc = await DeviceCodeModel.findOne({ codeHash: sha256Hex(req.body.deviceCode) });
      if (!dc || dc.expiresAt < new Date()) {
        throw new AppError(400, ErrorCode.DEVICE_EXPIRED_TOKEN, "Device code expired");
      }
      if (dc.status === "denied") {
        throw new AppError(403, ErrorCode.DEVICE_ACCESS_DENIED, "User denied device authorization");
      }
      if (dc.status === "pending") {
        if (dc.lastPollAt && Date.now() - dc.lastPollAt.getTime() < 2000) {
          throw new AppError(400, ErrorCode.DEVICE_SLOW_DOWN, "Polling too fast");
        }
        dc.lastPollAt = new Date();
        await dc.save();
        throw new AppError(400, ErrorCode.DEVICE_AUTHORIZATION_PENDING, "Authorization pending");
      }
      if (dc.status !== "approved" || !dc.userId || !dc.orgId || !dc.deviceId) {
        throw new AppError(400, ErrorCode.DEVICE_EXPIRED_TOKEN, "Device code already consumed");
      }

      dc.status = "consumed";
      await dc.save();

      const user = await UserModel.findById(dc.userId).lean();
      const membership = await MembershipModel.findOne({
        userId: dc.userId,
        orgId: dc.orgId,
      }).lean();
      if (!user || !membership) {
        throw new AppError(403, ErrorCode.RBAC_FORBIDDEN, "Membership not found");
      }

      const env = getEnv();
      const role = membership.role as Role;
      const scopes = scopesForRole(role);
      const accessToken = await signAccessJwt(
        {
          sub: String(user._id),
          orgId: String(dc.orgId),
          role,
          scopes,
          deviceId: String(dc.deviceId),
          kind: "cli",
        },
        env.JWT_KID
      );
      const refreshToken = randomTokenHex(32);
      const familyId = randomTokenHex(16);
      await SessionModel.create({
        userId: user._id,
        orgId: dc.orgId,
        familyId,
        tokenHash: sha256Hex(refreshToken),
        deviceId: dc.deviceId,
        expiresAt: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
      });

      res.json({
        accessToken,
        refreshToken,
        tokenType: "Bearer",
        expiresIn: 900,
        deviceId: String(dc.deviceId),
        user: {
          id: String(user._id),
          email: user.email,
          name: user.name,
          orgId: String(dc.orgId),
          role,
        },
        scopes,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
