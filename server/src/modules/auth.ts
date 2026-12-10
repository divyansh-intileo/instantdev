import { Router, type Response } from "express";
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
        if (!totpCode || !user.mfa.secret || !verifyTotp(user.mfa.secret, totpCode)) {
          throw new AppError(401, ErrorCode.AUTH_MFA_REQUIRED, "Valid TOTP code required");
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
      user.mfa.enabled = true;
      await user.save();
      res.json({ mfaEnabled: true });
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
