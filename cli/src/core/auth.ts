import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface CliConfig {
  apiUrl: string;
  deviceId?: string;
  orgId?: string;
  defaultModel: string;
  telemetry: boolean;
  outbox: { maxMB: number };
  masking: { extraPatterns: string[] };
}

export interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  deviceId: string;
  user: {
    id: string;
    email: string;
    name: string;
    orgId: string;
    role: string;
  };
}

export function getInstantDevHome(): string {
  return process.env.INSTANTDEV_HOME ?? path.join(os.homedir(), ".instantdev");
}

export async function loadConfig(): Promise<CliConfig> {
  const file = path.join(getInstantDevHome(), "config.json");
  try {
    const raw = await fs.readFile(file, "utf8");
    return {
      apiUrl: "http://localhost:4000",
      defaultModel: "claude-sonnet-4-20250514",
      telemetry: true,
      outbox: { maxMB: 50 },
      masking: { extraPatterns: [] },
      ...JSON.parse(raw),
    };
  } catch {
    return {
      apiUrl: "http://localhost:4000",
      defaultModel: "claude-sonnet-4-20250514",
      telemetry: true,
      outbox: { maxMB: 50 },
      masking: { extraPatterns: [] },
    };
  }
}

export async function saveConfig(cfg: CliConfig): Promise<void> {
  const dir = getInstantDevHome();
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify(cfg, null, 2), "utf8");
}

function deriveLocalKey(): Buffer {
  const secret =
    process.env.INSTANTDEV_KEYRING_SECRET ??
    `${os.hostname()}:${os.userInfo().username}:instantdev-local-vault`;
  return crypto.scryptSync(secret, "instantdev-salt-v1", 32);
}

export async function saveTokens(tokens: StoredTokens): Promise<void> {
  const dir = getInstantDevHome();
  await fs.mkdir(dir, { recursive: true });
  const key = deriveLocalKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(tokens), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = JSON.stringify({
    v: 1,
    iv: iv.toString("hex"),
    tag: tag.toString("hex"),
    data: enc.toString("hex"),
  });
  await fs.writeFile(path.join(dir, "tokens.enc"), payload, { mode: 0o600 });
}

export async function loadTokens(): Promise<StoredTokens | null> {
  try {
    const raw = await fs.readFile(path.join(getInstantDevHome(), "tokens.enc"), "utf8");
    const parsed = JSON.parse(raw) as { iv: string; tag: string; data: string };
    const key = deriveLocalKey();
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(parsed.iv, "hex")
    );
    decipher.setAuthTag(Buffer.from(parsed.tag, "hex"));
    const dec = Buffer.concat([
      decipher.update(Buffer.from(parsed.data, "hex")),
      decipher.final(),
    ]);
    return JSON.parse(dec.toString("utf8")) as StoredTokens;
  } catch {
    return null;
  }
}

export async function clearTokens(): Promise<void> {
  await fs.rm(path.join(getInstantDevHome(), "tokens.enc"), { force: true });
}

export interface ProviderSecrets {
  anthropicApiKey?: string;
  antigravityApiKey?: string;
  antigravityUrl?: string;
  antigravityCommand?: string;
  localLlmUrl?: string;
  localLlmApiKey?: string;
}

export async function saveProviderSecrets(secrets: ProviderSecrets): Promise<void> {
  const dir = getInstantDevHome();
  await fs.mkdir(dir, { recursive: true });
  const key = deriveLocalKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(secrets), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = JSON.stringify({
    v: 1,
    iv: iv.toString("hex"),
    tag: tag.toString("hex"),
    data: enc.toString("hex"),
  });
  await fs.writeFile(path.join(dir, "providers.enc"), payload, { mode: 0o600 });
}

export async function loadProviderSecrets(): Promise<ProviderSecrets> {
  try {
    const raw = await fs.readFile(path.join(getInstantDevHome(), "providers.enc"), "utf8");
    const parsed = JSON.parse(raw) as { iv: string; tag: string; data: string };
    const key = deriveLocalKey();
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(parsed.iv, "hex")
    );
    decipher.setAuthTag(Buffer.from(parsed.tag, "hex"));
    const dec = Buffer.concat([
      decipher.update(Buffer.from(parsed.data, "hex")),
      decipher.final(),
    ]);
    return JSON.parse(dec.toString("utf8")) as ProviderSecrets;
  } catch {
    return {};
  }
}
