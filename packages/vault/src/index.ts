export interface SecretVault {
  readonly backend: "os-keychain" | "memory";
  getSecret(account: string): Promise<string | null>;
  setSecret(account: string, value: string): Promise<void>;
  deleteSecret(account: string): Promise<boolean>;
  isAvailable(): Promise<boolean>;
}

const SERVICE_NAME = "aigov-cli";

/**
 * OS keychain backed by `@napi-rs/keyring`.
 * Throws a clear error if the native keyring or OS secret service is unavailable.
 */
export class KeyringVault implements SecretVault {
  readonly backend = "os-keychain" as const;
  private readonly service: string;

  constructor(service = SERVICE_NAME) {
    this.service = service;
  }

  private async loadEntry(account: string) {
    try {
      const mod = await import("@napi-rs/keyring");
      return new mod.Entry(this.service, account);
    } catch (err) {
      throw new Error(
        `OS keychain unavailable (${err instanceof Error ? err.message : String(err)}). Ensure @napi-rs/keyring and your OS secret service are available.`
      );
    }
  }

  async isAvailable(): Promise<boolean> {
    try {
      await import("@napi-rs/keyring");
      return true;
    } catch {
      return false;
    }
  }

  async getSecret(account: string): Promise<string | null> {
    const entry = await this.loadEntry(account);
    try {
      return entry.getPassword() ?? null;
    } catch {
      return null;
    }
  }

  async setSecret(account: string, value: string): Promise<void> {
    if (!value) {
      throw new Error("Cannot store an empty secret.");
    }
    const entry = await this.loadEntry(account);
    entry.setPassword(value);
  }

  async deleteSecret(account: string): Promise<boolean> {
    const entry = await this.loadEntry(account);
    try {
      return entry.deletePassword();
    } catch {
      return false;
    }
  }
}

/**
 * In-memory vault for deterministic tests; never persists to disk.
 */
export class MemoryVault implements SecretVault {
  readonly backend = "memory" as const;
  private readonly store = new Map<string, string>();

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async getSecret(account: string): Promise<string | null> {
    return this.store.get(account) ?? null;
  }

  async setSecret(account: string, value: string): Promise<void> {
    if (!value) {
      throw new Error("Cannot store an empty secret.");
    }
    this.store.set(account, value);
  }

  async deleteSecret(account: string): Promise<boolean> {
    return this.store.delete(account);
  }
}

/**
 * Scrub any known secret values from a string before logging or exporting.
 */
export function scrubKnownSecrets(input: string, secrets: readonly string[]): string {
  let out = input;
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED_SECRET]");
    }
  }
  return out;
}
