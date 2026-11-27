import * as vscode from 'vscode';
import { secretKey, secretKinds, type SecretKind, type SecretStore } from '../core/auth';
import { validateConnectionConfig, type ConnectionConfig } from '../core/config';
import { toFlinkSqlError } from '../core/errors';
import type { Logger } from '../core/logger';
import { globalRedactor } from '../core/redact';

const SETTINGS_SECTION = 'flinkSql';
const CONNECTIONS_KEY = 'connections';
const ACTIVE_KEY = 'flinkSql.activeConnection';

/** SecretStore backed by VS Code's SecretStorage (OS keychain). */
export class VsCodeSecretStore implements SecretStore {
  constructor(private readonly secrets: vscode.SecretStorage) {}
  get(key: string): Promise<string | undefined> {
    return Promise.resolve(this.secrets.get(key));
  }
  store(key: string, value: string): Promise<void> {
    globalRedactor.addSecret(value);
    return Promise.resolve(this.secrets.store(key, value));
  }
  delete(key: string): Promise<void> {
    return Promise.resolve(this.secrets.delete(key));
  }
}

export interface InvalidConnection {
  name: string;
  error: string;
}

/**
 * Connections: non-secret config in the user setting `flinkSql.connections`, secrets only in
 * SecretStorage, active connection in globalState.
 */
export class ConnectionStore implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly sub: vscode.Disposable;
  private cache?: { valid: ConnectionConfig[]; invalid: InvalidConnection[] };
  private reported = new Set<string>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    readonly secrets: SecretStore,
    private readonly logger: Logger,
  ) {
    this.sub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(`${SETTINGS_SECTION}.${CONNECTIONS_KEY}`)) {
        this.cache = undefined;
        this.emitter.fire();
      }
    });
  }

  private load(): { valid: ConnectionConfig[]; invalid: InvalidConnection[] } {
    if (this.cache) {
      return this.cache;
    }
    const raw = vscode.workspace.getConfiguration(SETTINGS_SECTION).get<unknown[]>(CONNECTIONS_KEY, []);
    const valid: ConnectionConfig[] = [];
    const invalid: InvalidConnection[] = [];
    const seen = new Set<string>();
    for (const entry of Array.isArray(raw) ? raw : []) {
      const name = (entry as { name?: unknown })?.name;
      try {
        const { config, warnings } = validateConnectionConfig(entry);
        if (seen.has(config.name)) {
          throw new Error(`Doppelter Verbindungsname „${config.name}“.`);
        }
        seen.add(config.name);
        valid.push(config);
        for (const w of warnings) {
          this.logger.warn(`Verbindung ${config.name}: ${w}`);
        }
      } catch (e) {
        const err = toFlinkSqlError(e);
        const msg = err.message;
        invalid.push({ name: typeof name === 'string' ? name : '?', error: msg });
        if (!this.reported.has(msg)) {
          this.reported.add(msg);
          this.logger.error(`${msg}${err.details ? `\n${err.details}` : ''}`);
        }
      }
    }
    this.cache = { valid, invalid };
    return this.cache;
  }

  list(): ConnectionConfig[] {
    return this.load().valid;
  }

  invalid(): InvalidConnection[] {
    return this.load().invalid;
  }

  get(name: string): ConnectionConfig | undefined {
    return this.list().find((c) => c.name === name);
  }

  activeName(): string | undefined {
    const name = this.context.globalState.get<string>(ACTIVE_KEY);
    if (name && this.get(name)) {
      return name;
    }
    const all = this.list();
    return all.length === 1 ? all[0].name : undefined;
  }

  active(): ConnectionConfig | undefined {
    const n = this.activeName();
    return n ? this.get(n) : undefined;
  }

  async setActive(name: string): Promise<void> {
    await this.context.globalState.update(ACTIVE_KEY, name);
    this.emitter.fire();
  }

  /**
   * Saves (adds, replaces or renames) a connection. Secrets go to SecretStorage only; the
   * settings entry is validated again so nothing secret can slip into it.
   */
  async save(
    config: ConnectionConfig,
    secrets: Partial<Record<SecretKind, string>>,
    opts: { previousName?: string; deleteKeys?: string[] } = {},
  ): Promise<void> {
    validateConnectionConfig(toSettingsObject(config));
    const settings = vscode.workspace.getConfiguration(SETTINGS_SECTION);
    const raw = settings.inspect<unknown[]>(CONNECTIONS_KEY)?.globalValue ?? [];
    const replaced = new Set([config.name, opts.previousName]);
    const list = Array.isArray(raw) ? raw : [];
    const idx = list.findIndex((c) => replaced.has((c as { name?: string })?.name));
    const others = list.filter((c) => !replaced.has((c as { name?: string })?.name));
    for (const [kind, value] of Object.entries(secrets)) {
      if (value) {
        await this.secrets.store(secretKey(config.name, kind as SecretKind), value);
      }
    }
    for (const key of opts.deleteKeys ?? []) {
      await this.secrets.delete(key);
    }
    // Keep the position of an edited connection.
    others.splice(idx >= 0 ? idx : others.length, 0, toSettingsObject(config));
    await settings.update(CONNECTIONS_KEY, others, vscode.ConfigurationTarget.Global);
    if (opts.previousName && opts.previousName !== config.name && this.context.globalState.get(ACTIVE_KEY) === opts.previousName) {
      await this.context.globalState.update(ACTIVE_KEY, config.name);
    }
    this.cache = undefined;
    this.emitter.fire();
  }

  async remove(name: string): Promise<void> {
    const config = this.get(name);
    const settings = vscode.workspace.getConfiguration(SETTINGS_SECTION);
    const raw = settings.inspect<unknown[]>(CONNECTIONS_KEY)?.globalValue ?? [];
    await settings.update(
      CONNECTIONS_KEY,
      (Array.isArray(raw) ? raw : []).filter((c) => (c as { name?: unknown })?.name !== name),
      vscode.ConfigurationTarget.Global,
    );
    if (config) {
      for (const kind of secretKinds(config)) {
        await this.secrets.delete(secretKey(name, kind));
      }
    }
    if (this.context.globalState.get(ACTIVE_KEY) === name) {
      await this.context.globalState.update(ACTIVE_KEY, undefined);
    }
    this.cache = undefined;
    this.emitter.fire();
  }

  dispose(): void {
    this.sub.dispose();
    this.emitter.dispose();
  }
}

/** Settings representation (drops undefined fields; contains no secrets by construction). */
export function toSettingsObject(c: ConnectionConfig): Record<string, unknown> {
  return JSON.parse(JSON.stringify(c)) as Record<string, unknown>;
}
