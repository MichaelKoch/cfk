import * as vscode from 'vscode';
import { capabilityMessage } from '../core/errors';
import type { SessionManager } from '../core/sessionManager';
import { BACKEND_LABELS, type BackendCapabilities, type CapabilityName } from '../core/types';
import type { ConnectionStore } from './connectionStore';
import type { ConnectionStatusCache } from './explorer';

/** Status bar item "CMF REST SQL · production-eu" plus context keys for capability-based menus. */
export class StatusBarController implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('flinkSql.connection', vscode.StatusBarAlignment.Left, 50);
  private running = 0;

  constructor(
    private readonly store: ConnectionStore,
    private readonly sessions: SessionManager,
    private readonly statuses: ConnectionStatusCache,
  ) {
    this.item.name = 'Flink SQL Verbindung';
    this.item.command = 'flinkSql.selectConnection';
    store.onDidChange(() => this.update());
    statuses.onDidChange(() => this.update());
    this.update();
    this.item.show();
  }

  setRunning(n: number): void {
    this.running = n;
    this.update();
  }

  update(): void {
    const c = this.store.active();
    if (!c) {
      this.item.text = '$(database) Flink SQL: keine Verbindung';
      this.item.tooltip = 'Verbindung auswählen oder mit „Flink SQL: Add Connection“ anlegen';
      this.item.backgroundColor = undefined;
      void this.setContext(undefined);
      return;
    }
    const status = this.statuses.get(c.name);
    const icon = this.running > 0 ? '$(sync~spin)' : status?.ok === false ? '$(warning)' : '$(database)';
    this.item.text = `${icon} ${BACKEND_LABELS[c.backendType]} · ${c.name}`;
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${c.name}** · ${BACKEND_LABELS[c.backendType]}\n\n`);
    md.appendText(`${c.baseUrl}\n`);
    if (status) {
      md.appendMarkdown(`\n${status.ok ? '$(check)' : '$(error)'} `).appendText(status.message);
    }
    if (this.running) {
      md.appendText(`\n${this.running} laufende Operation(en)`);
    }
    const caps = this.sessions.backend(c).capabilities();
    const missing = (Object.keys(caps) as CapabilityName[]).filter((k) => !caps[k] && k !== 'sessions');
    if (missing.length) {
      md.appendMarkdown('\n\n**Nicht verfügbar:**\n');
      for (const k of missing) {
        md.appendText(`\n• ${capabilityMessage(k)}`);
      }
    }
    this.item.tooltip = md;
    this.item.backgroundColor = status?.ok === false ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    void this.setContext(caps);
  }

  private async setContext(caps: BackendCapabilities | undefined): Promise<void> {
    await vscode.commands.executeCommand('setContext', 'flinkSql.hasActiveConnection', !!caps);
    await vscode.commands.executeCommand('setContext', 'flinkSql.running', this.running > 0);
    const names: CapabilityName[] = ['sessions', 'cancelOperation', 'pagination', 'catalogs', 'tableSchemas', 'explain', 'jobManagement', 'streamingResults'];
    for (const n of names) {
      await vscode.commands.executeCommand('setContext', `flinkSql.cap.${n}`, !!caps?.[n]);
    }
  }

  dispose(): void {
    this.item.dispose();
  }
}
