import * as vscode from 'vscode';
import type { Logger } from '../core/logger';
import { splitStatements } from '../core/sqlText';
import { parseWebviewMessage } from '../core/webviewProtocol';
import type { ConnectionStore } from './connectionStore';
import type { ExecutionService } from './execution';
import type { ResultRecord, ResultsService } from './results';
import { handleResultMessage, resultsHtml } from './resultsView';

export interface QueryPanelDeps {
  extensionUri: vscode.Uri;
  store: ConnectionStore;
  results: ResultsService;
  execution: ExecutionService;
  logger: Logger;
  onCancel: (id: string) => void;
}

/**
 * Editor tab with a SQL editor on top and the result grid of its last run below.
 * One panel per key (e.g. table); runs on the connection it was opened for.
 */
export class QueryPanel {
  private static readonly panels = new Map<string, QueryPanel>();
  private record?: ResultRecord;
  private pending?: ReturnType<typeof setTimeout>;
  private readonly subs: vscode.Disposable[] = [];

  /** Opens (or reveals) the panel for `key` with `sql` in the editor; nothing runs until the user executes it. */
  static show(deps: QueryPanelDeps, key: string, title: string, sql: string, connectionName: string): QueryPanel {
    const existing = QueryPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal();
      return existing;
    }
    const media = vscode.Uri.joinPath(deps.extensionUri, 'media');
    const panel = vscode.window.createWebviewPanel('flinkSql.query', title, vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [media],
      retainContextWhenHidden: true,
    });
    panel.iconPath = new vscode.ThemeIcon('table');
    panel.webview.html = resultsHtml(panel.webview, media, title, 'query');
    const qp = new QueryPanel(deps, key, panel, sql, connectionName);
    QueryPanel.panels.set(key, qp);
    return qp;
  }

  private constructor(
    private readonly deps: QueryPanelDeps,
    private readonly key: string,
    private readonly panel: vscode.WebviewPanel,
    private sql: string,
    private readonly connectionName: string,
  ) {
    this.subs.push(
      deps.results.onDidChange((r) => {
        if (!r || r === this.record) {
          this.scheduleUpdate();
        }
      }),
      panel.webview.onDidReceiveMessage((raw: unknown) => void this.onMessage(raw)),
      panel.onDidDispose(() => this.dispose()),
    );
  }

  private async onMessage(raw: unknown): Promise<void> {
    const msg = parseWebviewMessage(raw);
    if (!msg) {
      this.deps.logger.warn('Ungültige Nachricht aus der Abfrage-Webview ignoriert.');
      return;
    }
    switch (msg.type) {
      case 'ready':
        void this.panel.webview.postMessage({ type: 'query', sql: this.sql, connection: this.connectionName });
        break;
      case 'run':
        this.sql = msg.sql;
        void this.run(msg.sql);
        break;
      case 'selectResult':
        break;
      default:
        await handleResultMessage(msg, this.record, this.deps.results, this.deps.onCancel);
    }
    this.post();
  }

  private async run(sql: string): Promise<void> {
    const config = this.deps.store.get(this.connectionName);
    if (!config) {
      void vscode.window.showWarningMessage(`Flink SQL: Verbindung „${this.connectionName}“ existiert nicht mehr.`);
      return;
    }
    const statements = splitStatements(sql).map((s) => s.text);
    if (!statements.length) {
      void vscode.window.showWarningMessage('Flink SQL: Kein SQL-Statement gefunden.');
      return;
    }
    // A new run replaces the panel's result; stop fetching the previous one.
    const prev = this.record;
    if (prev?.stream && prev.isActive && prev.backend.capabilities().cancelOperation) {
      this.deps.onCancel(prev.id);
    }
    await this.deps.execution.runAll(config, statements, {
      reveal: false,
      onRecord: (r) => {
        this.record = r;
        this.post();
      },
    });
  }

  private scheduleUpdate(delay = 150): void {
    if (this.pending) {
      return;
    }
    this.pending = setTimeout(() => {
      this.pending = undefined;
      this.post();
    }, delay);
  }

  private post(): void {
    const state = (this.record && this.deps.results.viewState(this.record)) ?? {
      type: 'empty' as const,
      message: 'Noch keine Ergebnisse. Abfrage mit „Ausführen“ (Strg+Enter) starten.',
    };
    void this.panel.webview.postMessage(state);
  }

  private dispose(): void {
    QueryPanel.panels.delete(this.key);
    if (this.pending) {
      clearTimeout(this.pending);
    }
    // Closing the tab stops a still running query (streaming SELECTs would run forever).
    const r = this.record;
    if (r?.isActive && r.backend.capabilities().cancelOperation) {
      this.deps.onCancel(r.id);
    }
    for (const s of this.subs) {
      s.dispose();
    }
  }
}
