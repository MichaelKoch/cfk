import * as vscode from 'vscode';
import { capabilityMessage, toFlinkSqlError } from '../core/errors';
import type { SessionManager } from '../core/sessionManager';
import { BACKEND_LABELS, type ConnectionStatus, type StatementSummary } from '../core/types';
import type { ConnectionStore } from './connectionStore';

// ---- Connections ----------------------------------------------------------------------------

export class ConnectionStatusCache {
  private readonly map = new Map<string, { ok: boolean; message: string; at: number }>();
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  set(name: string, s: ConnectionStatus | { ok: false; message: string }): void {
    this.map.set(name, { ok: s.ok, message: s.message, at: Date.now() });
    this.emitter.fire();
  }
  get(name: string): { ok: boolean; message: string; at: number } | undefined {
    return this.map.get(name);
  }
}

export class ConnectionItem extends vscode.TreeItem {
  constructor(
    readonly connectionName: string,
    active: boolean,
    backendLabel: string,
    status: { ok: boolean; message: string } | undefined,
  ) {
    super(connectionName, vscode.TreeItemCollapsibleState.None);
    const state = status ? (status.ok ? 'Verbunden' : 'Fehler') : 'Bereit';
    this.description = `${backendLabel}${active ? ' · aktiv' : ''}`;
    this.tooltip = new vscode.MarkdownString(
      `**${connectionName}** (${backendLabel})\n\n${state}${status ? ` · ${status.message}` : ' · noch nicht getestet'}`,
    );
    this.iconPath = new vscode.ThemeIcon(
      status?.ok === false ? 'error' : active ? 'circle-filled' : 'circle-outline',
      status?.ok === false
        ? new vscode.ThemeColor('errorForeground')
        : status?.ok
          ? new vscode.ThemeColor('testing.iconPassed')
          : new vscode.ThemeColor('charts.yellow'),
    );
    this.contextValue = active ? 'flinkSqlConnection.active' : 'flinkSqlConnection';
    this.command = { command: 'flinkSql.selectConnection', title: 'Aktivieren', arguments: [connectionName] };
  }
}

export class ConnectionsTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(
    private readonly store: ConnectionStore,
    private readonly statuses: ConnectionStatusCache,
  ) {
    store.onDidChange(() => this.emitter.fire());
    statuses.onDidChange(() => this.emitter.fire());
  }

  getTreeItem(e: vscode.TreeItem): vscode.TreeItem {
    return e;
  }

  getChildren(): vscode.TreeItem[] {
    const active = this.store.activeName();
    const items: vscode.TreeItem[] = this.store
      .list()
      .map((c) => new ConnectionItem(c.name, c.name === active, BACKEND_LABELS[c.backendType], this.statuses.get(c.name)));
    for (const bad of this.store.invalid()) {
      const it = new vscode.TreeItem(`${bad.name} (ungültig)`);
      it.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow'));
      it.tooltip = bad.error;
      it.description = 'Einstellungen prüfen';
      it.command = { command: 'workbench.action.openSettingsJson', title: 'Einstellungen öffnen' };
      items.push(it);
    }
    return items;
  }
}

// ---- Catalog --------------------------------------------------------------------------------

export type CatalogNode =
  | { kind: 'catalog'; catalog: string }
  | { kind: 'database'; catalog: string; database: string }
  | { kind: 'table'; catalog: string; database: string; table: string }
  | { kind: 'column'; label: string; description: string; tooltip: string }
  | { kind: 'info'; label: string; tooltip?: string; error?: boolean };

export class CatalogTreeProvider implements vscode.TreeDataProvider<CatalogNode> {
  private readonly emitter = new vscode.EventEmitter<CatalogNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private generation = 0;

  constructor(
    private readonly store: ConnectionStore,
    private readonly sessions: SessionManager,
  ) {
    store.onDidChange(() => this.refresh());
  }

  refresh(): void {
    this.generation++;
    this.emitter.fire(undefined);
  }

  getTreeItem(n: CatalogNode): vscode.TreeItem {
    const C = vscode.TreeItemCollapsibleState;
    switch (n.kind) {
      case 'catalog': {
        const it = new vscode.TreeItem(n.catalog, C.Collapsed);
        it.iconPath = new vscode.ThemeIcon('library');
        it.contextValue = 'flinkSqlCatalog';
        return it;
      }
      case 'database': {
        const it = new vscode.TreeItem(n.database, C.Collapsed);
        it.iconPath = new vscode.ThemeIcon('database');
        it.contextValue = 'flinkSqlDatabase';
        return it;
      }
      case 'table': {
        const caps = this.backendCaps();
        const it = new vscode.TreeItem(n.table, caps?.tableSchemas ? C.Collapsed : C.None);
        it.iconPath = new vscode.ThemeIcon('table', new vscode.ThemeColor('charts.green'));
        it.tooltip = `${n.catalog}.${n.database}.${n.table}`;
        it.contextValue = 'flinkSqlTable';
        // Tree views have no double-click event: the click command detects a second click on the same table.
        it.command = { command: 'flinkSql.tableClicked', title: 'Tabelle abfragen', arguments: [n] };
        return it;
      }
      case 'column': {
        const it = new vscode.TreeItem(n.label, C.None);
        it.description = n.description;
        it.tooltip = n.tooltip;
        it.iconPath = new vscode.ThemeIcon('symbol-field');
        return it;
      }
      case 'info': {
        const it = new vscode.TreeItem(n.label, C.None);
        it.tooltip = n.tooltip ?? n.label;
        it.iconPath = new vscode.ThemeIcon(n.error ? 'error' : 'info', n.error ? new vscode.ThemeColor('errorForeground') : undefined);
        return it;
      }
    }
  }

  private backendCaps() {
    const c = this.store.active();
    return c ? this.sessions.backend(c).capabilities() : undefined;
  }

  async getChildren(n?: CatalogNode): Promise<CatalogNode[]> {
    const config = this.store.active();
    if (!config) {
      return [];
    }
    const backend = this.sessions.backend(config);
    const caps = backend.capabilities();
    if (!caps.catalogs) {
      return [{ kind: 'info', label: capabilityMessage('catalogs') }];
    }
    const gen = this.generation;
    try {
      const nodes = await this.sessions.withSession(config, 'metadata', async (b, sid): Promise<CatalogNode[]> => {
        if (!n) {
          return (await b.listCatalogs(sid)).map((c) => ({ kind: 'catalog', catalog: c.name }));
        }
        switch (n.kind) {
          case 'catalog':
            return (await b.listDatabases(sid, n.catalog)).map((d) => ({ kind: 'database', catalog: n.catalog, database: d.name }));
          case 'database':
            return (await b.listTables(sid, n.catalog, n.database)).map((t) => ({
              kind: 'table',
              catalog: n.catalog,
              database: n.database,
              table: t.name,
            }));
          case 'table': {
            if (!b.getTableSchema || !caps.tableSchemas) {
              return [{ kind: 'info', label: capabilityMessage('tableSchemas') }];
            }
            const schema = await b.getTableSchema(sid, { catalog: n.catalog, database: n.database, table: n.table });
            return schema.columns.map((c) => ({
              kind: 'column',
              label: c.name,
              description: `${c.type}${c.nullable ? '' : ' NOT NULL'}${c.key ? ` · ${c.key}` : ''}`,
              tooltip: [c.type, c.extras, c.watermark ? `WATERMARK ${c.watermark}` : undefined].filter(Boolean).join('\n'),
            }));
          }
          default:
            return [];
        }
      });
      if (gen !== this.generation) {
        return [];
      }
      return nodes.length ? nodes : [{ kind: 'info', label: 'Keine Einträge' }];
    } catch (e) {
      const err = toFlinkSqlError(e);
      return [{ kind: 'info', label: err.message, tooltip: err.message, error: true }];
    }
  }
}

// ---- Running jobs ---------------------------------------------------------------------------

type JobNode = { kind: 'job'; job: StatementSummary } | { kind: 'info'; label: string; error?: boolean };

const ACTIVE_STATES = new Set(['pending', 'running']);

export class JobsTreeProvider implements vscode.TreeDataProvider<JobNode> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  /** Count of running jobs for the view badge/description. */
  count = 0;
  onCount?: (n: number | undefined) => void;

  constructor(
    private readonly store: ConnectionStore,
    private readonly sessions: SessionManager,
  ) {
    store.onDidChange(() => this.refresh());
  }

  refresh(): void {
    this.emitter.fire();
  }

  getTreeItem(n: JobNode): vscode.TreeItem {
    if (n.kind === 'info') {
      const it = new vscode.TreeItem(n.label);
      it.tooltip = n.label;
      it.iconPath = new vscode.ThemeIcon(n.error ? 'error' : 'info');
      return it;
    }
    const j = n.job;
    const it = new vscode.TreeItem(j.id);
    it.description = `${j.nativeState}${j.createdAt ? ` · seit ${new Date(j.createdAt).toLocaleString()}` : ''}`;
    it.tooltip = new vscode.MarkdownString().appendCodeblock(j.statement ?? '', 'sql').appendText(j.detail ? `\n${j.detail}` : '');
    it.iconPath = new vscode.ThemeIcon(
      j.state === 'running' ? 'pulse' : 'clock',
      new vscode.ThemeColor(j.state === 'running' ? 'testing.iconPassed' : 'charts.yellow'),
    );
    it.contextValue = 'flinkSqlJob';
    return it;
  }

  async getChildren(): Promise<JobNode[]> {
    const config = this.store.active();
    if (!config) {
      this.onCount?.(undefined);
      return [];
    }
    const backend = this.sessions.backend(config);
    if (!backend.capabilities().jobManagement || !backend.listStatements) {
      this.onCount?.(undefined);
      return [{ kind: 'info', label: capabilityMessage('jobManagement') }];
    }
    try {
      const jobs = (await backend.listStatements()).filter((j) => ACTIVE_STATES.has(j.state));
      this.count = jobs.length;
      this.onCount?.(jobs.length);
      return jobs.length ? jobs.map((job) => ({ kind: 'job', job })) : [{ kind: 'info', label: 'Keine laufenden Jobs' }];
    } catch (e) {
      this.onCount?.(undefined);
      return [{ kind: 'info', label: toFlinkSqlError(e).message, error: true }];
    }
  }
}
