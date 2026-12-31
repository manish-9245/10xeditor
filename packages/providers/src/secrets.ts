/**
 * Secret storage boundary. API keys must never land in the repo, project
 * files, op-logs or HTTP responses. Today keys come from the environment;
 * the OS keychain implementation is a deliberate, honest placeholder.
 */
export interface SecretStore {
  readonly name: string;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Reads from environment variables. Read-only: set/delete throw. */
export class EnvSecretStore implements SecretStore {
  readonly name = "env";
  #env: Record<string, string | undefined>;
  constructor(env: Record<string, string | undefined> = process.env) {
    this.#env = env;
  }
  async get(key: string): Promise<string | null> {
    const value = this.#env[key];
    return typeof value === "string" && value.length > 0 ? value : null;
  }
  async set(_key: string, _value: string): Promise<void> {
    throw new Error("EnvSecretStore is read-only; set the variable in your shell or use the OS keychain store");
  }
  async delete(_key: string): Promise<void> {
    throw new Error("EnvSecretStore is read-only; unset the variable in your shell");
  }
}

/**
 * Placeholder for OS keychain storage (macOS Keychain via `security`,
 * Linux Secret Service via `secret-tool`, Windows DPAPI). Not implemented
 * yet — it fails loudly instead of silently writing secrets to a file.
 */
export class KeychainSecretStore implements SecretStore {
  readonly name = "os-keychain";
  async get(_key: string): Promise<string | null> {
    return null;
  }
  async set(_key: string, _value: string): Promise<void> {
    throw new Error(
      "OS keychain storage is not implemented yet. For now set the API key as an environment variable; it is never stored by 10xeditor.",
    );
  }
  async delete(_key: string): Promise<void> {
    throw new Error("OS keychain storage is not implemented yet.");
  }
}
