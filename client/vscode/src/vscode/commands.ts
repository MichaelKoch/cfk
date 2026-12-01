import * as vscode from 'vscode';
import type { MemorySecretStore } from '../core/auth';
import type { ConnectionConfig } from '../core/config';
import type { Logger } from '../core/logger';
import { UnsupportedCapabilityError, toFlinkSqlError } from '../core/errors';
import type { SessionManager } from '../core/sessionManager';
import { selectTableSql, splitStatements, statementAt } from '../core/sqlText';
import { BACKEND_LABELS } from '../core/types';
import type { SqlBackendFactory } from '../backends/factory';
import { ConnectionEditor } from './connectionEditor';
import type { ConnectionStore } from './connectionStore';
import type { ErrorReporter } from './errorReporter';
import type { ExecutionService } from './execution';
import type { CatalogNode, CatalogTreeProvider, ConnectionItem, ConnectionStatusCache, JobsTreeProvider } from './explorer';
import type { ResultsService } from './results';
import { QueryPanel } from './queryPanel';
import type { ResultsViewProvider } from './resultsView';

export interface CommandDeps {
  store: ConnectionStore;
  sessions: SessionManager;
  execution: ExecutionService;
  results: ResultsService;
  resultsView: ResultsViewProvider;
  catalog: CatalogTreeProvider;
  jobs: JobsTreeProvider;
  statuses: ConnectionStatusCache;
  errors: ErrorReporter;
  factoryWith: (secrets: MemorySecretStore) => SqlBackendFactory;
  extensionUri: vscode.Uri;
  logger: Logger;
}

/** Returns the SQL to run: selection, else the statement at the cursor, else the whole document. */
export function sqlFromEditor(editor: vscode.TextEditor, selectionOnly: boolean): string[] | undefined {
  const doc = editor.document;
  const sel = editor.selection;
  if (!sel.isEmpty) {
    return splitStatements(doc.getText(sel)).map((s) => s.text);
  }
  if (selectionOnly) {
    return undefined;
  }
  const text = doc.getText();
  const all = splitStatements(text);
  if (all.length <= 1) {
    return all.map((s) => s.text);
  }
  const at = statementAt(text, doc.offsetAt(sel.active));
  if (at) {
    // Briefly highlight what is executed.
    editor.selection = new vscode.Selection(doc.positionAt(at.start), doc.positionAt(at.end));
    return [at.text];
  }
  return all.map((s) => s.text);
}

export function registerCommands(context: vscode.ExtensionContext, d: CommandDeps): void {
  const reg = (id: string, fn: (...args: unknown[]) => unknown): void => {
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: unknown[]) => {
        try {
          await fn(...args);
        } catch (e) {
          d.errors.report(e);
        }
      }),
    );
  };

  /** Active connection; asks the user to pick or add one if none is active. */
  async function requireActive(): Promise<ConnectionConfig | undefined> {
    const active = d.store.active();
    if (active) {
      return active;
    }
    const name = await selectConnection();
    return name ? d.store.get(name) : undefined;
  }

  async function selectConnection(): Promise<string | undefined> {
    const items: (vscode.QuickPickItem & { name?: string; add?: boolean })[] = d.store.list().map((c) => ({
      label: c.name,
      description: `${BACKEND_LABELS[c.backendType]} · ${c.baseUrl}`,
      detail: d.statuses.get(c.name)?.message,
      picked: c.name === d.store.activeName(),
      name: c.name,
    }));
    items.push({ label: '$(add) Neue Verbindung …', add: true });
    const choice = await vscode.window.showQuickPick(items, { title: 'Flink SQL: Aktive Verbindung', placeHolder: 'Verbindung auswählen' });
    if (!choice) {
      return undefined;
    }
    if (choice.add) {
      openEditor();
      return undefined;
    }
    await d.store.setActive(choice.name!);
    return choice.name;
  }

  function nameArg(arg: unknown): string | undefined {
    if (typeof arg === 'string') {
      return arg;
    }
    return (arg as ConnectionItem | undefined)?.connectionName;
  }

  /** Opens the connection form (new connection without name). */
  function openEditor(name?: string): void {
    ConnectionEditor.show(
      { extensionUri: d.extensionUri, store: d.store, factoryWith: d.factoryWith, statuses: d.statuses, logger: d.logger },
      name,
    );
  }

  reg('flinkSql.addConnection', () => openEditor());

  reg('flinkSql.editConnection', async (arg) => {
    const name =
      nameArg(arg) ??
      (await vscode.window.showQuickPick(
        d.store.list().map((c) => c.name),
        { title: 'Flink SQL: Verbindung bearbeiten' },
      ));
    if (name && d.store.get(name)) {
      openEditor(name);
    }
  });

  reg('flinkSql.selectConnection', async (arg) => {
    const name = nameArg(arg);
    if (name && d.store.get(name)) {
      await d.store.setActive(name);
      return;
    }
    await selectConnection();
  });

  reg('flinkSql.testConnection', async (arg) => {
    const name = nameArg(arg);
    const config = name ? d.store.get(name) : await requireActive();
    if (!config) {
      return;
    }
    const backend = d.sessions.backend(config);
    try {
      const status = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Teste ${config.name} …`, cancellable: true },
        (_p, token) => {
          const ctrl = new AbortController();
          token.onCancellationRequested(() => ctrl.abort());
          return backend.testConnection(ctrl.signal);
        },
      );
      d.statuses.set(config.name, status);
      void vscode.window.showInformationMessage(`Flink SQL: ${config.name} verbunden – ${status.message} (${status.latencyMs} ms)`);
    } catch (e) {
      const err = toFlinkSqlError(e);
      d.statuses.set(config.name, { ok: false, message: err.message });
      d.errors.report(err, `Verbindungstest ${config.name}`);
    }
  });

  reg('flinkSql.removeConnection', async (arg) => {
    const name = nameArg(arg) ?? (await vscode.window.showQuickPick(d.store.list().map((c) => c.name), { title: 'Verbindung entfernen' }));
    if (!name) {
      return;
    }
    const ok = await vscode.window.showWarningMessage(
      `Verbindung „${name}“ und ihre gespeicherten Secrets entfernen?`,
      { modal: true },
      'Entfernen',
    );
    if (ok === 'Entfernen') {
      await d.sessions.closeConnection(name);
      await d.store.remove(name);
    }
  });

  const execute = async (selectionOnly: boolean, explain: boolean): Promise<void> => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showWarningMessage('Flink SQL: Kein aktiver Editor.');
      return;
    }
    const statements = sqlFromEditor(editor, selectionOnly);
    if (!statements) {
      void vscode.window.showWarningMessage('Flink SQL: Bitte zuerst SQL markieren.');
      return;
    }
    if (!statements.length) {
      void vscode.window.showWarningMessage('Flink SQL: Kein SQL-Statement gefunden.');
      return;
    }
    const config = await requireActive();
    if (!config) {
      return;
    }
    if (explain) {
      if (!d.sessions.backend(config).capabilities().explain) {
        d.errors.report(new UnsupportedCapabilityError('explain'));
        return;
      }
      await d.execution.run(config, statements[0], { explain: true });
      return;
    }
    await d.execution.runAll(config, statements);
    d.jobs.refresh();
  };

  reg('flinkSql.executeStatement', () => execute(false, false));
  reg('flinkSql.executeSelection', () => execute(true, false));
  reg('flinkSql.explainStatement', () => execute(false, true));

  reg('flinkSql.cancelOperation', async () => {
    const active = d.results.active().filter((r) => r.op || r.phase === 'submitting');
    if (!active.length) {
      void vscode.window.showInformationMessage('Flink SQL: Keine laufende Operation.');
      return;
    }
    let target = active[0];
    if (active.length > 1) {
      const choice = await vscode.window.showQuickPick(
        active.map((r) => ({ label: r.statement.replace(/\s+/g, ' ').slice(0, 80), description: `${r.connectionName} · ${r.phase}`, r })),
        { title: 'Welche Operation abbrechen?' },
      );
      if (!choice) {
        return;
      }
      target = choice.r;
    }
    await d.execution.cancel(target);
  });

  /** Opens a query panel (SQL editor + results) with a SELECT for a catalog table; the user runs it. */
  const queryTable = async (arg: unknown): Promise<void> => {
    const n = arg as CatalogNode | undefined;
    if (n?.kind !== 'table') {
      return;
    }
    const config = await requireActive();
    if (!config) {
      return;
    }
    QueryPanel.show(
      {
        extensionUri: d.extensionUri,
        store: d.store,
        results: d.results,
        execution: d.execution,
        logger: d.logger,
        onCancel: (id) => {
          const r = d.results.get(id);
          if (r) {
            void d.execution.cancel(r);
          }
        },
      },
      `${config.name}\u0000${n.catalog}\u0000${n.database}\u0000${n.table}`,
      n.table,
      selectTableSql(n),
      config.name,
    );
  };
  reg('flinkSql.queryTable', queryTable);

  // Double-click: second click on the same table within DOUBLE_CLICK_MS.
  const DOUBLE_CLICK_MS = 500;
  let lastClick: { key: string; at: number } | undefined;
  reg('flinkSql.tableClicked', async (arg) => {
    const n = arg as CatalogNode | undefined;
    if (n?.kind !== 'table') {
      return;
    }
    const key = `${n.catalog}\u0000${n.database}\u0000${n.table}`;
    const now = Date.now();
    if (lastClick?.key === key && now - lastClick.at < DOUBLE_CLICK_MS) {
      lastClick = undefined;
      await queryTable(n);
      return;
    }
    lastClick = { key, at: now };
  });

  reg('flinkSql.refreshCatalog', () => {
    d.catalog.refresh();
    d.jobs.refresh();
  });
  reg('flinkSql.refreshJobs', () => d.jobs.refresh());

  reg('flinkSql.openResults', async () => {
    const all = d.results.all();
    if (all.length > 1) {
      const choice = await vscode.window.showQuickPick(
        all.map((r) => ({
          label: r.statement.replace(/\s+/g, ' ').slice(0, 80),
          description: `${r.connectionName} · ${r.phase}`,
          detail: new Date(r.startedAt).toLocaleString(),
          id: r.id,
        })),
        { title: 'Flink SQL: Ergebnis öffnen' },
      );
      if (!choice) {
        return;
      }
      d.results.select(choice.id);
    }
    await d.resultsView.reveal();
  });
}
