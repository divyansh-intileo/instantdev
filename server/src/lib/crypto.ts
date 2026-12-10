import crypto from "node:crypto";
import {
  exportPKCS8,
  exportSPKI,
  generateKeyPair,
  importPKCS8,
  importSPKI,
  jwtVerify,
  SignJWT,
  type KeyLike,
} from "jose";
import * as OTPAuth from "otpauth";
import type { Role } from "@instantdev/shared";

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function randomTokenHex(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("hex");
}

export function generateUserCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const part = (len: number) =>
    Array.from({ length: len }, () => chars[crypto.randomInt(chars.length)]).join("");
  return `${part(4)}-${part(4)}`;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex) return false;
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  const expected = Buffer.from(hashHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

let cachedKeys: { privateKey: KeyLike; publicKey: KeyLike; kid: string } | null = null;

export async function getJwtKeys(kid = "kid-dev-1", privPem?: string, pubPem?: string) {
  if (cachedKeys && cachedKeys.kid === kid) {
    return cachedKeys;
  }
  if (privPem && pubPem) {
    const privateKey = await importPKCS8(privPem, "ES256");
    const publicKey = await importSPKI(pubPem, "ES256");
    cachedKeys = { privateKey, publicKey, kid };
    return cachedKeys;
  }
  const pair = await generateKeyPair("ES256", { extractable: true });
  await exportPKCS8(pair.privateKey);
  await exportSPKI(pair.publicKey);
  cachedKeys = { privateKey: pair.privateKey, publicKey: pair.publicKey, kid };
  return cachedKeys;
}

export interface AccessTokenPayload {
  sub: string;
  orgId: string;
  role: Role;
  scopes: string[];
  deviceId?: string;
  kind: "web" | "cli";
}

export async function signAccessJwt(
  payload: AccessTokenPayload,
  kid = "kid-dev-1",
  expiresInSeconds = 900
): Promise<string> {
  const { privateKey } = await getJwtKeys(kid);
  return new SignJWT({ ...payload })
    .setProtectedHeader({ alg: "ES256", kid })
    .setIssuedAt()
    .setExpirationTime(`${expiresInSeconds}s`)
    .setSubject(payload.sub)
    .sign(privateKey);
}

export async function verifyAccessJwt(token: string, kid = "kid-dev-1"): Promise<AccessTokenPayload> {
  const { publicKey } = await getJwtKeys(kid);
  const { payload } = await jwtVerify(token, publicKey, { algorithms: ["ES256"] });
  return {
    sub: String(payload.sub),
    orgId: String(payload.orgId),
    role: payload.role as Role,
    scopes: Array.isArray(payload.scopes) ? (payload.scopes as string[]) : [],
    ...(payload.deviceId ? { deviceId: String(payload.deviceId) } : {}),
    kind: payload.kind === "cli" ? "cli" : "web",
  };
}

export function computeEventHash(
  prevHash: string,
  data: { taskId: string; seq: number; type: string; payload: unknown; at: string }
): string {
  return sha256Hex(
    `${prevHash}|${data.taskId}|${data.seq}|${data.type}|${JSON.stringify(data.payload)}|${data.at}`
  );
}

export function generateTotpSecret(email: string): { secret: string; uri: string } {
  const totp = new OTPAuth.TOTP({
    issuer: "InstantDev",
    label: email,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
  });
  return { secret: totp.secret.base32, uri: totp.toString() };
}

export function verifyTotp(secretBase32: string, code: string): boolean {
  const totp = new OTPAuth.TOTP({
    issuer: "InstantDev",
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
  const delta = totp.validate({ token: code, window: 1 });
  return delta !== null;
}
