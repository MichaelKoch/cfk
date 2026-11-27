import type { SqlBackend } from './backend';
import { OperationCancelledError, isAbortError, toFlinkSqlError } from './errors';
import { backoffDelay, realClock, type BackoffOptions, type Clock } from './polling';
import type { ResultColumn, ResultRow } from './types';

export type StreamPhase = 'fetching' | 'paused' | 'complete' | 'stopped' | 'error';

export interface ResultStreamOptions {
  /** Maximum rows kept in memory (and shown). */
  maxRows: number;
  /**
   * true: unbounded result, keep the newest maxRows rows (ring buffer).
   * false/undefined: stop at maxRows and wait for loadMore().
   */
  rolling: boolean;
  clock?: Clock;
  /** Backoff while the backend has no new rows. */
  emptyBackoff?: BackoffOptions;
}

export interface ResultStreamSnapshot {
  phase: StreamPhase;
  columns: ResultColumn[];
  rowCount: number;
  /** Rows received in total, including dropped ones. */
  totalReceived: number;
  /** Rows dropped by the ring buffer. */
  dropped: number;
  /** More rows can be fetched (token available). */
  hasMore: boolean;
  /** Paused because the row limit was reached. */
  limitReached: boolean;
  /** Any row kind other than +I seen (changelog result). */
  changelog: boolean;
  hasRows: boolean;
  error?: string;
}

const EMPTY_BACKOFF: BackoffOptions = { initialMs: 200, maxMs: 3000, factor: 1.5, jitter: 0.1 };

/** Incrementally fetches result pages of one operation, bounded in memory. */
export class ResultStream {
  private rows: ResultRow[] = [];
  private columns: ResultColumn[] = [];
  private token: string | undefined;
  private started = false;
  private exhausted = false;
  private phase: StreamPhase = 'paused';
  private limit: number;
  private totalReceived = 0;
  private dropped = 0;
  private changelog = false;
  private hasRows = true;
  private error?: string;
  private ctrl?: AbortController;
  private loop?: Promise<void>;
  private readonly listeners = new Set<() => void>();
  private readonly clock: Clock;

  constructor(
    private readonly backend: Pick<SqlBackend, 'fetchResults'>,
    private readonly sessionId: string,
    private readonly operationId: string,
    private readonly o: ResultStreamOptions,
  ) {
    this.limit = o.maxRows;
    this.clock = o.clock ?? realClock;
  }

  onChange(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private emit(): void {
    for (const l of this.listeners) {
      l();
    }
  }

  snapshot(): ResultStreamSnapshot {
    return {
      phase: this.phase,
      columns: this.columns,
      rowCount: this.rows.length,
      totalReceived: this.totalReceived,
      dropped: this.dropped,
      hasMore: !this.exhausted,
      limitReached: !this.o.rolling && this.rows.length >= this.limit && !this.exhausted,
      changelog: this.changelog,
      hasRows: this.hasRows,
      error: this.error,
    };
  }

  /** Rows [offset, offset+count) of the buffer. */
  slice(offset: number, count: number): ResultRow[] {
    return this.rows.slice(offset, offset + count);
  }

  allRows(): readonly ResultRow[] {
    return this.rows;
  }

  get isRolling(): boolean {
    return this.o.rolling;
  }

  /** Starts or resumes fetching. */
  start(): void {
    if (this.loop || this.exhausted || this.phase === 'stopped') {
      return;
    }
    this.phase = 'fetching';
    this.error = undefined;
    this.ctrl = new AbortController();
    const signal = this.ctrl.signal;
    this.loop = this.run(signal).finally(() => {
      this.loop = undefined;
      this.emit();
    });
    this.emit();
  }

  /** Bounded mode: raises the limit by maxRows and continues. */
  loadMore(): void {
    if (!this.o.rolling) {
      this.limit = this.rows.length + this.o.maxRows;
    }
    this.start();
  }

  /** Stops fetching for now; start() resumes. Does not cancel the operation. */
  pause(): Promise<void> {
    if (this.phase === 'fetching') {
      this.phase = 'paused';
    }
    this.ctrl?.abort();
    return this.loop ?? Promise.resolve();
  }

  /** Stops fetching for good (panel closed, operation cancelled). */
  async stop(): Promise<void> {
    const wasDone = this.phase === 'complete' || this.phase === 'error';
    this.ctrl?.abort();
    await (this.loop ?? Promise.resolve());
    if (!wasDone) {
      this.phase = 'stopped';
    }
    this.emit();
  }

  private append(rows: ResultRow[]): void {
    this.totalReceived += rows.length;
    for (const r of rows) {
      if (r.kind !== '+I') {
        this.changelog = true;
      }
    }
    this.rows.push(...rows);
    if (this.o.rolling && this.rows.length > this.o.maxRows) {
      const drop = this.rows.length - this.o.maxRows;
      this.rows.splice(0, drop);
      this.dropped += drop;
    }
  }

  private async run(signal: AbortSignal): Promise<void> {
    let emptyAttempts = 0;
    try {
      while (!signal.aborted) {
        if (!this.o.rolling && this.rows.length >= this.limit) {
          this.phase = 'paused';
          return;
        }
        const page = await this.backend.fetchResults(this.sessionId, this.operationId, this.started ? this.token : undefined, signal);
        this.started = true;
        if (page.columns.length) {
          this.columns = page.columns;
        }
        this.hasRows = page.hasRows;
        this.append(page.rows);
        this.token = page.nextPageToken;
        if (this.token === undefined) {
          this.exhausted = true;
          this.phase = 'complete';
          return;
        }
        if (page.rows.length) {
          this.emit();
        }
        if (page.notReady || page.rows.length === 0) {
          await this.clock.sleep(backoffDelay(emptyAttempts++, this.o.emptyBackoff ?? EMPTY_BACKOFF), signal);
        } else {
          emptyAttempts = 0;
        }
      }
    } catch (e) {
      if (isAbortError(e) || e instanceof OperationCancelledError) {
        return;
      }
      const err = toFlinkSqlError(e);
      this.error = err.message;
      this.phase = 'error';
    }
  }
}
