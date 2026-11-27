import * as vscode from 'vscode';
import { SqlBackendFactory } from './backends/factory';
import type { MemorySecretStore } from './core/auth';
import { RedactingLogger } from './core/logger';
import { globalRedactor } from './core/redact';
import { SessionManager } from './core/sessionManager';
import { registerCommands } from './vscode/commands';
import { ConnectionStore, VsCodeSecretStore } from './vscode/connectionStore';
import { ErrorReporter } from './vscode/errorReporter';
import { ExecutionService } from './vscode/execution';
import { CatalogTreeProvider, ConnectionStatusCache, ConnectionsTreeProvider, JobsTreeProvider } from './vscode/explorer';
import { ResultsService } from './vscode/results';
import { RESULTS_VIEW_ID, ResultsViewProvider } from './vscode/resultsView';
import { StatusBarController } from './vscode/statusBar';

let sessions: SessionManager | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Flink SQL', { log: true });
  const logger = new RedactingLogger((level, msg) => output[level](msg), globalRedactor);
  const secrets = new VsCodeSecretStore(context.secrets);
  const store = new ConnectionStore(context, secrets, logger);
  const errors = new ErrorReporter(logger, output);
  const cfg = () => vscode.workspace.getConfiguration('flinkSql');

  const factory = new SqlBackendFactory({ secrets, redactor: globalRedactor, logger });
  const factoryWith = (s: MemorySecretStore) => new SqlBackendFactory({ secrets: s, redactor: globalRedactor, logger });
  // Sessions live only in memory: nothing is restored after a restart.
  sessions = new SessionManager(factory, logger, {
    heartbeatMs: (c) => c.gateway?.heartbeatIntervalMs ?? 60000,
  });

  const statuses = new ConnectionStatusCache();
  const results = new ResultsService(() => cfg().get<number>('results.maxRows', 1000));
  results.pageSize = cfg().get<number>('results.pageSize', 100);
  // The cancel callback runs only on user action, after `execution` is initialised.
  const resultsView: ResultsViewProvider = new ResultsViewProvider(context.extensionUri, results, logger, (id) => {
    const r = results.get(id);
    if (r) {
      void execution.cancel(r);
    }
  });
  const execution = new ExecutionService(
    sessions,
    results,
    logger,
    errors,
    () => ({
      statusTimeoutMs: cfg().get<number>('execution.statusTimeoutMs', 300000),
      maxRows: results.maxRows,
    }),
    () => resultsView.reveal(),
  );

  const connectionsTree = new ConnectionsTreeProvider(store, statuses);
  const catalog = new CatalogTreeProvider(store, sessions);
  const jobs = new JobsTreeProvider(store, sessions);
  const jobsView = vscode.window.createTreeView('flinkSql.jobs', { treeDataProvider: jobs });
  jobs.onCount = (n) => {
    jobsView.badge = n ? { value: n, tooltip: `${n} laufende Jobs` } : undefined;
  };
  const statusBar = new StatusBarController(store, sessions, statuses);
  execution.onDidChangeRunning(() => statusBar.setRunning(execution.running));
  results.onDidChange(() => statusBar.setRunning(execution.running));

  // A changed or removed connection must not keep sessions with stale settings.
  let known = new Map(store.list().map((c) => [c.name, JSON.stringify(c)]));
  store.onDidChange(() => {
    const now = new Map(store.list().map((c) => [c.name, JSON.stringify(c)]));
    for (const [name, fp] of known) {
      if (now.get(name) !== fp) {
        void sessions?.closeConnection(name);
      }
    }
    known = now;
  });

  context.subscriptions.push(
    output,
    store,
    results,
    resultsView,
    execution,
    statusBar,
    jobsView,
    vscode.window.registerTreeDataProvider('flinkSql.connections', connectionsTree),
    vscode.window.registerTreeDataProvider('flinkSql.catalog', catalog),
    vscode.window.registerWebviewViewProvider(RESULTS_VIEW_ID, resultsView, { webviewOptions: { retainContextWhenHidden: false } }),
  );

  registerCommands(context, {
    store,
    sessions,
    execution,
    results,
    resultsView,
    catalog,
    jobs,
    statuses,
    errors,
    factoryWith,
    extensionUri: context.extensionUri,
    logger,
  });
  logger.info('Flink SQL Erweiterung aktiviert.');
}

/** Closes all sessions (bounded time) so no gateway sessions or CMF SELECT statements are left behind. */
export async function deactivate(): Promise<void> {
  await sessions?.closeAll(4000);
  sessions = undefined;
}
