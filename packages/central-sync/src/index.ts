import crypto from "node:crypto";
import {
  SignedPolicyBundleSchema,
  type AuditEvent,
  type ResourceRecord,
  type SignedPolicyBundle,
  type UsageRecord,
} from "@aigov/schemas";
import type { SecretVault } from "@aigov/vault";

/**
 * Resolve Central Brain bearer token: prefers scoped CI machine token
 * (`AIGOV_MACHINE_TOKEN`) over interactive keychain token.
 */
export async function resolveCentralAccessToken(opts: {
  vault: SecretVault;
  envToken?: string | undefined;
}): Promise<string | null> {
  const machine = opts.envToken ?? process.env["AIGOV_MACHINE_TOKEN"];
  if (machine && machine.trim().length > 0) {
    return machine.trim();
  }
  return opts.vault.getSecret("instantdev:access_token");
}

export interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
}

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
}

export interface UserIdentity {
  user_id: string;
  email: string;
  org_id: string;
  tenant_id: string;
  roles: string[];
  effective_policy_version: string;
}

/**
 * Canonical JSON serialization for Ed25519 policy bundle verification.
 */
export function canonicalBundleMessage(bundle: Omit<SignedPolicyBundle, "signature">): Buffer {
  const canonical = JSON.stringify({
    bundle_id: bundle.bundle_id,
    org_id: bundle.org_id,
    policy_version: bundle.policy_version,
    issued_at: bundle.issued_at,
    expires_at: bundle.expires_at,
    algorithm: bundle.algorithm,
    key_id: bundle.key_id,
    payload: bundle.payload,
  });
  return Buffer.from(canonical, "utf8");
}

/**
 * Verify an Ed25519-signed policy bundle against a pinned Central public key (PEM).
 */
export function verifyPolicyBundleSignature(
  bundle: SignedPolicyBundle,
  publicKeyPem: string
): boolean {
  const parsed = SignedPolicyBundleSchema.parse(bundle);
  const { signature, ...unsigned } = parsed;
  const msg = canonicalBundleMessage(unsigned);
  const sigBuf = Buffer.from(signature, "base64url");
  return crypto.verify(null, msg, publicKeyPem, sigBuf);
}

/**
 * Check whether a cached signed policy bundle is still within its offline validity window.
 */
export function isPolicyBundleValid(
  bundle: SignedPolicyBundle,
  now: Date = new Date()
): boolean {
  const expiresAt = Date.parse(bundle.expires_at);
  return Number.isFinite(expiresAt) && now.getTime() < expiresAt;
}

/**
 * Build the sanitized resource registration payload for Central Brain.
 * Never includes API keys, endpoint tokens, or local internal addresses.
 */
export function toCentralResourcePayload(resource: ResourceRecord) {
  return {
    alias: resource.alias,
    kind: resource.kind,
    provider: resource.provider,
    scope: resource.scope,
    models: resource.models.map((m) => ({
      name: m.name,
      ...(m.version ? { version: m.version } : {}),
    })),
    account_alias: resource.account_alias,
  };
}

export class CentralClient {
  private readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit & { accessToken?: string } = {}
  ): Promise<T> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(init.headers as Record<string, string> | undefined),
    };
    if (init.accessToken) {
      headers["Authorization"] = `Bearer ${init.accessToken}`;
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Central API ${path} failed (${res.status}): ${body}`);
    }
    return (await res.json()) as T;
  }

  initiateDeviceFlow(): Promise<DeviceCodeResponse> {
    return this.requestJson<DeviceCodeResponse>("/v1/oauth/device/code", {
      method: "POST",
      body: "{}",
    });
  }

  pollDeviceToken(deviceCode: string): Promise<TokenResponse> {
    return this.requestJson<TokenResponse>("/v1/oauth/token", {
      method: "POST",
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: deviceCode,
      }),
    });
  }

  refreshAccessToken(refreshToken: string): Promise<TokenResponse> {
    return this.requestJson<TokenResponse>("/v1/oauth/token", {
      method: "POST",
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    });
  }

  async revokeToken(token: string): Promise<void> {
    await this.requestJson("/v1/oauth/revoke", {
      method: "POST",
      body: JSON.stringify({ token }),
    });
  }

  fetchMe(accessToken: string): Promise<UserIdentity> {
    return this.requestJson<UserIdentity>("/v1/me", {
      method: "GET",
      accessToken,
    });
  }

  async fetchSignedPolicyBundle(accessToken: string): Promise<SignedPolicyBundle> {
    const raw = await this.requestJson<unknown>("/v1/policy/bundle", {
      method: "GET",
      accessToken,
    });
    return SignedPolicyBundleSchema.parse(raw);
  }

  registerResource(
    accessToken: string,
    resource: ResourceRecord
  ): Promise<{ resource_id: string; approval_state: ResourceRecord["approval_state"] }> {
    return this.requestJson("/v1/resources", {
      method: "POST",
      accessToken,
      body: JSON.stringify(toCentralResourcePayload(resource)),
    });
  }

  async revokeResource(accessToken: string, resourceId: string): Promise<void> {
    await this.requestJson(`/v1/resources/${encodeURIComponent(resourceId)}`, {
      method: "DELETE",
      accessToken,
    });
  }

  syncEvents(
    accessToken: string,
    batch: {
      idempotency_key: string;
      events: AuditEvent[];
      usage: UsageRecord[];
    }
  ): Promise<{ accepted: number; duplicates: number }> {
    return this.requestJson("/v1/sync/events", {
      method: "POST",
      accessToken,
      body: JSON.stringify(batch),
    });
  }
}
