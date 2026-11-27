import type { ConnectionConfig } from './config';
import { AuthenticationError } from './errors';
import type { Redactor } from './redact';

/** Minimal secret storage; the extension backs it with vscode.ExtensionContext.secrets. */
export interface SecretStore {
  get(key: string): Promise<string | undefined>;
  store(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export type SecretKind = 'password' | 'bearerToken' | `header:${string}`;

export function secretKey(connectionName: string, kind: SecretKind): string {
  return `flinkSql/${encodeURIComponent(connectionName)}/${kind}`;
}

/** All secret slots a connection may use (for deletion when the connection is removed). */
export function secretKinds(config: ConnectionConfig): SecretKind[] {
  const kinds: SecretKind[] = ['password', 'bearerToken'];
  for (const h of config.customHeaders ?? []) {
    if (h.secret) {
      kinds.push(`header:${h.name.toLowerCase()}`);
    }
  }
  return kinds;
}

/**
 * Supplies authentication headers for a connection. Secrets are read lazily per request,
 * registered with the redactor and never cached in plain objects that could be serialised.
 */
export class AuthProvider {
  constructor(
    private readonly config: ConnectionConfig,
    private readonly secrets: SecretStore,
    private readonly redactor: Redactor,
  ) {
    for (const h of config.customHeaders ?? []) {
      if (h.secret) {
        redactor.addSecretHeader(h.name);
      }
    }
  }

  async headers(): Promise<Record<string, string>> {
    const c = this.config;
    const out: Record<string, string> = {};
    // Non-secret custom headers are sent for every auth type (e.g. routing headers).
    for (const h of c.customHeaders ?? []) {
      if (!h.secret && h.value !== undefined) {
        out[h.name] = h.value;
      }
    }
    switch (c.authenticationType) {
      case 'none':
        break;
      case 'basic': {
        const pw = await this.require('password', 'Passwort');
        const encoded = Buffer.from(`${c.username ?? ''}:${pw}`, 'utf8').toString('base64');
        this.redactor.addSecret(encoded);
        out.Authorization = `Basic ${encoded}`;
        break;
      }
      case 'bearerToken': {
        const token = await this.require('bearerToken', 'Bearer Token');
        out.Authorization = `Bearer ${token}`;
        break;
      }
      case 'customHeaders':
        break;
    }
    for (const h of c.customHeaders ?? []) {
      if (h.secret) {
        out[h.name] = await this.require(`header:${h.name.toLowerCase()}`, `Header ${h.name}`);
      }
    }
    return out;
  }

  private async require(kind: SecretKind, label: string): Promise<string> {
    const v = await this.secrets.get(secretKey(this.config.name, kind));
    if (!v) {
      throw new AuthenticationError(
        `${label} für Verbindung „${this.config.name}“ fehlt im sicheren Speicher. Führe „Flink SQL: Add Connection“ erneut aus.`,
      );
    }
    this.redactor.addSecret(v);
    return v;
  }
}

/** In-memory SecretStore: used to test a connection before its secrets are persisted, and in tests. */
export class MemorySecretStore implements SecretStore {
  private readonly map = new Map<string, string>();
  constructor(private readonly fallback?: SecretStore) {}
  async get(key: string): Promise<string | undefined> {
    return this.map.get(key) ?? (await this.fallback?.get(key));
  }
  async store(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
  /** Stored keys (never values) – for assertions in tests. */
  keys(): string[] {
    return [...this.map.keys()];
  }
}
