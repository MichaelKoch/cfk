import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { SqlBackendFactory } from '../backends/factory';
import { MemorySecretStore, secretKey, type SecretKind } from '../core/auth';
import { validateConnectionConfig, type ConnectionConfig } from '../core/config';
import {
  draftFromConfig,
  parseConnectionFormMessage,
  planSecrets,
  storedSecretFlags,
  type ConnectionFormInit,
  type FormSecrets,
} from '../core/connectionForm';
import { toFlinkSqlError } from '../core/errors';
import type { Logger } from '../core/logger';
import { globalRedactor } from '../core/redact';
import type { ConnectionStore } from './connectionStore';
import type { ConnectionStatusCache } from './explorer';

type Outgoing =
  | ConnectionFormInit
  | { type: 'busy'; action: 'test' | 'save' }
  | { type: 'result'; ok: boolean; message: string; warnings?: string[] }
  | { type: 'file'; field: string; path: string };

/**
 * Form editor for one connection (new or existing) in an editor tab. Secret values only travel
 * webview -> extension; the webview learns only whether a secret is stored.
 */
export class ConnectionEditor implements vscode.Disposable {
  private static readonly open = new Map<string, ConnectionEditor>();
  private readonly panel: vscode.WebviewPanel;
  private readonly subs: vscode.Disposable[] = [];
  private busy = false;

  static show(
    deps: { extensionUri: vscode.Uri; store: ConnectionStore; factoryWith: (s: MemorySecretStore) => SqlBackendFactory; statuses: ConnectionStatusCache; logger: Logger },
    name?: string,
  ): void {
    const key = name ?? '\0new';
    const existing = ConnectionEditor.open.get(key);
    if (existing) {
      existing.panel.reveal();
      return;
    }
    ConnectionEditor.open.set(key, new ConnectionEditor(deps, key, name ? deps.store.get(name) : undefined));
  }

  private constructor(
    private readonly d: { extensionUri: vscode.Uri; store: ConnectionStore; factoryWith: (s: MemorySecretStore) => SqlBackendFactory; statuses: ConnectionStatusCache; logger: Logger },
    private readonly key: string,
    private previous: ConnectionConfig | undefined,
  ) {
    const media = vscode.Uri.joinPath(d.extensionUri, 'media');
    this.panel = vscode.window.createWebviewPanel(
      'flinkSql.connectionEditor',
      previous ? `Verbindung: ${previous.name}` : 'Neue Flink-SQL-Verbindung',
      vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true },
    );
    this.panel.iconPath = vscode.Uri.joinPath(media, 'flink.svg');
    this.panel.webview.html = this.html(media);
    this.subs.push(
      this.panel.webview.onDidReceiveMessage((m: unknown) => void this.onMessage(m)),
      this.panel.onDidDispose(() => this.dispose()),
    );
  }

  private post(m: Outgoing): void {
    void this.panel.webview.postMessage(m);
  }

  private async onMessage(raw: unknown): Promise<void> {
    const msg = parseConnectionFormMessage(raw);
    if (!msg) {
      this.d.logger.warn('Ungültige Nachricht aus dem Verbindungs-Editor ignoriert.');
      return;
    }
    switch (msg.type) {
      case 'ready':
        this.post({
          type: 'init',
          mode: this.previous ? 'edit' : 'add',
          draft: draftFromConfig(this.previous),
          storedSecrets: await storedSecretFlags(this.previous, this.d.store.secrets),
          existingNames: this.d.store.list().map((c) => c.name).filter((n) => n !== this.previous?.name),
        });
        return;
      case 'cancel':
        this.panel.dispose();
        return;
      case 'pickFile': {
        const files = await vscode.window.showOpenDialog({
          canSelectMany: false,
          title: msg.field === 'caFile' ? 'CA-Zertifikat (PEM)' : msg.field === 'clientCertFile' ? 'Client-Zertifikat (PEM)' : 'Client-Schlüssel (PEM)',
          filters: { PEM: ['pem', 'crt', 'cer', 'key'], Alle: ['*'] },
        });
        if (files?.[0]) {
          this.post({ type: 'file', field: msg.field, path: files[0].fsPath });
        }
        return;
      }
      case 'test':
      case 'save':
        if (this.busy) {
          return;
        }
        this.busy = true;
        this.post({ type: 'busy', action: msg.type });
        try {
          await (msg.type === 'test' ? this.test(msg.draft, msg.secrets) : this.save(msg.draft, msg.secrets));
        } finally {
          this.busy = false;
        }
        return;
    }
  }

  private validate(draft: Record<string, unknown>): { config: ConnectionConfig; warnings: string[] } | undefined {
    try {
      const r = validateConnectionConfig(draft);
      const clash = this.d.store.get(r.config.name);
      if (clash && r.config.name !== this.previous?.name) {
        this.post({ type: 'result', ok: false, message: `Eine Verbindung „${r.config.name}“ existiert bereits.` });
        return undefined;
      }
      return r;
    } catch (e) {
      const err = toFlinkSqlError(e);
      this.post({ type: 'result', ok: false, message: err.details ?? err.message });
      return undefined;
    }
  }

  private async test(draft: Record<string, unknown>, typed: FormSecrets): Promise<void> {
    const v = this.validate(draft);
    if (!v) {
      return;
    }
    // Test with typed secrets, falling back to stored ones (also after a rename) – in memory only.
    const plan = await planSecrets(v.config, this.previous, typed, this.d.store.secrets);
    const temp = new MemorySecretStore();
    for (const [kind, value] of Object.entries(plan.effective)) {
      await temp.store(secretKey(v.config.name, kind as SecretKind), value!);
    }
    const backend = this.d.factoryWith(temp).create(v.config);
    try {
      const status = await backend.testConnection();
      this.post({ type: 'result', ok: true, message: `Verbunden: ${status.message} (${status.latencyMs} ms)`, warnings: v.warnings });
      if (this.previous?.name === v.config.name) {
        this.d.statuses.set(v.config.name, status);
      }
    } catch (e) {
      const err = toFlinkSqlError(e);
      this.d.logger.warn(`Verbindungstest ${v.config.name}: ${err.message}${err.details ? `\n${err.details}` : ''}`);
      this.post({ type: 'result', ok: false, message: globalRedactor.redact(err.message), warnings: v.warnings });
    } finally {
      backend.dispose();
    }
  }

  private async save(draft: Record<string, unknown>, typed: FormSecrets): Promise<void> {
    const v = this.validate(draft);
    if (!v) {
      return;
    }
    const plan = await planSecrets(v.config, this.previous, typed, this.d.store.secrets);
    if (plan.missing.length) {
      const labels = plan.missing.map((k) => (k === 'password' ? 'Passwort' : k === 'bearerToken' ? 'Bearer Token' : `Header ${k.slice(7)}`));
      this.post({ type: 'result', ok: false, message: `Bitte ausfüllen: ${labels.join(', ')}.` });
      return;
    }
    try {
      await this.d.store.save(v.config, plan.store, { previousName: this.previous?.name, deleteKeys: plan.deleteKeys });
      if (!this.previous) {
        await this.d.store.setActive(v.config.name);
      }
      void vscode.window.showInformationMessage(`Flink SQL: Verbindung „${v.config.name}“ gespeichert.`);
      this.panel.dispose();
    } catch (e) {
      this.post({ type: 'result', ok: false, message: toFlinkSqlError(e).message });
    }
  }

  private html(media: vscode.Uri): string {
    const w = this.panel.webview;
    const nonce = randomBytes(16).toString('base64');
    const css = w.asWebviewUri(vscode.Uri.joinPath(media, 'connection.css'));
    const js = w.asWebviewUri(vscode.Uri.joinPath(media, 'connection.js'));
    const csp = [
      "default-src 'none'",
      `style-src ${w.cspSource}`,
      `img-src ${w.cspSource} data:`,
      `script-src 'nonce-${nonce}'`,
      "connect-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css.toString()}">
<title>Flink SQL Verbindung</title>
</head>
<body>
<main id="app"></main>
<script nonce="${nonce}" src="${js.toString()}"></script>
</body>
</html>`;
  }

  dispose(): void {
    ConnectionEditor.open.delete(this.key);
    for (const s of this.subs) {
      s.dispose();
    }
  }
}
