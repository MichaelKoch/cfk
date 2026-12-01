import * as vscode from 'vscode';
import type { ConnectionConfig } from '../core/config';
import { UnsupportedCapabilityError, isAbortError, toFlinkSqlError } from '../core/errors';
import { StatementExecutor } from '../core/executor';
import type { Logger } from '../core/logger';
import { ResultStream } from '../core/resultStream';
import type { SessionManager } from '../core/sessionManager';
import type { OperationStatus } from '../core/types';
import type { ErrorReporter } from './errorReporter';
import type { ResultRecord, ResultsService } from './results';

export interface RunOptions {
  explain?: boolean;
  /** Reveal the results panel (default true; the query panel shows its own results). */
  reveal?: boolean;
  /** Called with the result record as soon as it exists. */
  onRecord?: (record: ResultRecord) => void;
}

export interface ExecutionSettings {
  statusTimeoutMs: number;
  maxRows: number;
}

/** Runs statements through the SqlBackend interface only; no backend-specific branches here. */
export class ExecutionService implements vscode.Disposable {
  private readonly executor = new StatementExecutor('exec');
  private readonly emitter = new vscode.EventEmitter<void>();
  /** Fires when the number of running operations changes (status bar). */
  readonly onDidChangeRunning = this.emitter.event;

  constructor(
    private readonly sessions: SessionManager,
    private readonly results: ResultsService,
    private readonly logger: Logger,
    private readonly errors: ErrorReporter,
    private readonly settings: () => ExecutionSettings,
    private readonly revealResults: () => Promise<void>,
  ) {}

  get running(): number {
    return this.results.active().length;
  }

  /** Executes statements sequentially; stops at the first failure. */
  async runAll(config: ConnectionConfig, statements: string[], opts: RunOptions = {}): Promise<void> {
    for (const s of statements) {
      const ok = await this.run(config, s, opts);
      if (!ok) {
        break;
      }
    }
  }

  async run(config: ConnectionConfig, statement: string, opts: RunOptions = {}): Promise<boolean> {
    const backend = this.sessions.backend(config);
    if (opts.explain && !backend.capabilities().explain) {
      this.errors.report(new UnsupportedCapabilityError('explain'));
      return false;
    }
    const sql = opts.explain && !/^\s*EXPLAIN\b/i.test(statement) ? `EXPLAIN ${statement}` : statement;
    const record = this.results.create(sql, config.name, backend, !!opts.explain);
    opts.onRecord?.(record);
    record.addLog(`Sende Statement an ${record.backendLabel} · ${config.name}`);
    this.emitter.fire();
    if (opts.reveal !== false) {
      void this.revealResults();
    }
    const { statusTimeoutMs, maxRows } = this.settings();
    const short = sql.replace(/\s+/g, ' ').slice(0, 50);

    try {
      const status = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Flink SQL: ${short}`, cancellable: true },
        async (progress, token) => {
          const sub = token.onCancellationRequested(() => record.abort.abort());
          try {
            progress.report({ message: `wird an ${config.name} gesendet …` });
            const op = await this.sessions.withSession(
              config,
              'query',
              (b, sessionId) => b.executeStatement(sessionId, sql, { signal: record.abort.signal }),
              record.abort.signal,
            );
            record.op = op;
            record.set({ phase: 'pending' });
            record.addLog(`Operation ${op.operationId} angelegt.`);
            return await this.executor.waitFor(backend, op, {
              timeoutMs: statusTimeoutMs,
              signal: record.abort.signal,
              onStatus: (s) => this.onStatus(record, s, progress),
            });
          } finally {
            sub.dispose();
          }
        },
      );
      return this.afterSettled(record, status, maxRows);
    } catch (e) {
      if (isAbortError(e) || record.abort.signal.aborted) {
        await this.cancelRecord(record, 'Vom Benutzer abgebrochen.');
        return false;
      }
      const err = toFlinkSqlError(e);
      record.set({ phase: 'failed', error: err.message, finishedAt: Date.now() });
      record.addLog(`Fehler: ${err.message}`);
      this.errors.report(err);
      return false;
    } finally {
      this.emitter.fire();
    }
  }

  private onStatus(record: ResultRecord, s: OperationStatus, progress: vscode.Progress<{ message?: string }>): void {
    if (s.nativeState !== record.operationState) {
      record.addLog(`Status: ${s.nativeState}${s.detail ? ` – ${s.detail}` : ''}`);
    }
    const phase = s.state === 'pending' ? 'pending' : s.state === 'running' ? 'running' : record.phase;
    record.set({ operationState: s.nativeState, detail: s.detail, phase });
    progress.report({ message: s.state === 'pending' ? 'wartet …' : 'läuft …' });
  }

  private afterSettled(record: ResultRecord, status: OperationStatus, maxRows: number): boolean {
    const now = Date.now();
    switch (status.state) {
      case 'failed':
        record.set({ phase: 'failed', error: status.detail ?? 'Statement fehlgeschlagen.', finishedAt: now });
        void vscode.window.showErrorMessage(`Flink SQL: ${status.detail ?? 'Statement fehlgeschlagen.'}`);
        return false;
      case 'cancelled':
      case 'closed':
        record.set({ phase: 'cancelled', finishedAt: now });
        return false;
      case 'timeout':
        record.set({ phase: 'failed', error: 'Das Server-Timeout des Statements wurde überschritten.', finishedAt: now });
        return false;
      default:
        break;
    }
    if (status.detached && !status.resultsAvailable) {
      record.set({ phase: 'detached', finishedAt: now });
      record.addLog('Statement läuft als Hintergrund-Job weiter.');
      return true;
    }
    const op = record.op!;
    const stream = new ResultStream(record.backend, op.sessionId, op.operationId, {
      maxRows,
      rolling: status.bounded === false,
    });
    record.set({ phase: 'fetching' });
    record.addLog(status.bounded === false ? 'Unbegrenztes Ergebnis: Zeilen werden live geladen.' : 'Lade Ergebnisse …');
    record.attachStream(stream);
    return true;
  }

  /** Explicit user cancel: stops fetching and cancels the operation on the server. */
  async cancel(record: ResultRecord): Promise<void> {
    const caps = record.backend.capabilities();
    if (!caps.cancelOperation) {
      this.errors.report(new UnsupportedCapabilityError('cancelOperation'));
      return;
    }
    record.abort.abort();
    await this.cancelRecord(record, 'Abbruch angefordert.');
  }

  private async cancelRecord(record: ResultRecord, reason: string): Promise<void> {
    await record.stream?.stop();
    const op = record.op;
    record.addLog(reason);
    if (op && record.backend.capabilities().cancelOperation) {
      try {
        await record.backend.cancelOperation(op.sessionId, op.operationId);
        record.addLog('Operation auf dem Server abgebrochen.');
      } catch (e) {
        const err = toFlinkSqlError(e);
        record.addLog(`Abbrechen fehlgeschlagen: ${err.message}`);
        this.errors.report(err);
      }
    } else if (op) {
      record.addLog('Das Backend unterstützt kein Abbrechen; das Statement läuft auf dem Server weiter.');
    }
    record.set({ phase: 'cancelled', finishedAt: Date.now() });
    this.emitter.fire();
    this.logger.info(`Operation abgebrochen: ${record.statement.slice(0, 80)}`);
  }

  dispose(): void {
    this.executor.dispose();
    this.emitter.dispose();
  }
}
