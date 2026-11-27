import type { SqlBackend } from './backend';
import { DEFAULT_BACKOFF, PollRegistry, anySignal, poll, type BackoffOptions, type Clock } from './polling';
import type { ExecutionOptions, OperationStatus, SqlOperation } from './types';
import { TERMINAL_STATES } from './types';

export interface WaitOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  clock?: Clock;
  backoff?: BackoffOptions;
  onStatus?: (s: OperationStatus) => void;
}

/** True once the caller can stop waiting: terminal, results ready, or running detached as a job. */
export function isSettled(s: OperationStatus): boolean {
  return TERMINAL_STATES.has(s.state) || s.resultsAvailable || !!s.detached;
}

/**
 * Executes statements and waits for them. One polling loop per operation, shared by all callers
 * (PollRegistry); dispose() stops every loop.
 */
export class StatementExecutor {
  private readonly registry = new PollRegistry();

  constructor(private readonly keyPrefix: string) {}

  submit(backend: SqlBackend, sessionId: string, statement: string, options?: ExecutionOptions): Promise<SqlOperation> {
    return backend.executeStatement(sessionId, statement, options);
  }

  key(op: Pick<SqlOperation, 'sessionId' | 'operationId'>): string {
    return `${this.keyPrefix}/${op.sessionId}/${op.operationId}`;
  }

  isPolling(op: Pick<SqlOperation, 'sessionId' | 'operationId'>): boolean {
    return this.registry.isRunning(this.key(op));
  }

  /** Polls the operation status with backoff until it settles, times out or is aborted. */
  waitFor(backend: SqlBackend, op: SqlOperation, o: WaitOptions): Promise<OperationStatus> {
    return this.registry.run(this.key(op), (loopSignal) =>
      poll((s) => backend.getOperationStatus(op.sessionId, op.operationId, s), {
        until: isSettled,
        timeoutMs: o.timeoutMs,
        signal: anySignal(loopSignal, o.signal),
        clock: o.clock,
        backoff: o.backoff ?? DEFAULT_BACKOFF,
        onValue: (s) => o.onStatus?.(s),
        timeoutMessage: `Das Statement hat nach ${Math.round(o.timeoutMs / 1000)} s noch keine Ergebnisse geliefert.`,
      }),
    );
  }

  get activeLoops(): number {
    return this.registry.size;
  }

  dispose(): void {
    this.registry.dispose();
  }
}
