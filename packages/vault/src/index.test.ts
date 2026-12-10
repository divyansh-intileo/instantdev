import { describe, expect, it } from "vitest";
import { MemoryVault, scrubKnownSecrets } from "./index.js";

describe("@aigov/vault", () => {
  it("stores, retrieves, and deletes secrets in MemoryVault", async () => {
    const vault = new MemoryVault();
    expect(await vault.getSecret("claude:personal")).toBeNull();
    await vault.setSecret("claude:personal", "sk-ant-secret-12345");
    expect(await vault.getSecret("claude:personal")).toBe("sk-ant-secret-12345");
    expect(await vault.deleteSecret("claude:personal")).toBe(true);
    expect(await vault.getSecret("claude:personal")).toBeNull();
  });

  it("scrubs known secrets from exported text", () => {
    const text = "Using key sk-ant-secret-12345 for request";
    expect(scrubKnownSecrets(text, ["sk-ant-secret-12345"])).toBe(
      "Using key [REDACTED_SECRET] for request"
    );
  });
});
