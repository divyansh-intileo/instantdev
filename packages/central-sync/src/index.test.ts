import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { ResourceRecord, SignedPolicyBundle } from "@aigov/schemas";
import { MemoryVault } from "@aigov/vault";
import {
  CentralClient,
  canonicalBundleMessage,
  isPolicyBundleValid,
  resolveCentralAccessToken,
  toCentralResourcePayload,
  verifyPolicyBundleSignature,
} from "./index.js";

describe("@aigov/central-sync", () => {
  it("verifies valid Ed25519 signed policy bundles and rejects tampering", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const unsigned = {
      bundle_id: "bnd_1",
      org_id: "org_1",
      policy_version: "pol_v1",
      issued_at: "2026-12-01T00:00:00.000Z",
      expires_at: "2099-12-01T00:00:00.000Z",
      algorithm: "Ed25519" as const,
      key_id: "key_1",
      payload: {
        rules: {
          blocked_providers: [],
          require_human_approval_for: ["deploy" as const],
          content_logging_enabled: false,
          allow_unapproved_personal_cloud: false,
        },
        resource_allowlist: ["my-ollama"],
      },
    };

    const sig = crypto
      .sign(null, canonicalBundleMessage(unsigned), privateKey)
      .toString("base64url");
    const bundle: SignedPolicyBundle = { ...unsigned, signature: sig };

    expect(verifyPolicyBundleSignature(bundle, pubPem)).toBe(true);
    expect(isPolicyBundleValid(bundle)).toBe(true);

    const tampered: SignedPolicyBundle = {
      ...bundle,
      payload: {
        ...bundle.payload,
        rules: { ...bundle.payload.rules, content_logging_enabled: true },
      },
    };
    expect(verifyPolicyBundleSignature(tampered, pubPem)).toBe(false);
  });

  it("never includes secrets or local endpoints in Central resource payloads", () => {
    const resource: ResourceRecord = {
      resource_id: "res_1",
      alias: "local-ollama",
      kind: "local_llm",
      provider: "ollama",
      endpoint_region: "http://127.0.0.1:11434",
      adapter_name: "@aigov/adapters-openai",
      adapter_version: "0.1.0",
      account_alias: null,
      scope: "personal",
      approval_state: "approved",
      allowed_data_classes: ["public", "internal", "restricted"],
      models: [{ name: "llama3.1:8b", version: "sha256:abc" }],
    };

    const payload = toCentralResourcePayload(resource);
    const json = JSON.stringify(payload);
    expect(json).not.toContain("127.0.0.1");
    expect(json).not.toContain("endpoint_region");
    expect(payload.alias).toBe("local-ollama");
  });

  it("supports scoped CI machine tokens and rejects cross-tenant access (H-010)", async () => {
    const vault = new MemoryVault();
    await vault.setSecret("instantdev:access_token", "user-token");
    expect(
      await resolveCentralAccessToken({ vault, envToken: "ci-machine-token" })
    ).toBe("ci-machine-token");

    const server = http.createServer((req, res) => {
      if (req.url === "/v1/resources/res_other_tenant" && req.method === "DELETE") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden: cross-tenant access denied" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as AddressInfo;

    const client = new CentralClient(`http://127.0.0.1:${addr.port}`);
    await expect(
      client.revokeResource("ci-machine-token", "res_other_tenant")
    ).rejects.toThrow("403");

    await new Promise<void>((r) => server.close(() => r()));
  });
});
