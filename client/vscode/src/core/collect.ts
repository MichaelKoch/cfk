import type { SqlBackend } from './backend';
import { OperationCancelledError, StatementExecutionError, TimeoutError } from './errors';
import { DEFAULT_BACKOFF, poll, realClock, type BackoffOptions, type Clock } from './polling';
import type { ExecutionOptions, ResultColumn, ResultRow, TableIdentifier, TableSchema } from './types';
import { TERMINAL_STATES } from './types';

export interface CollectOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  clock?: Clock;
  backoff?: BackoffOptions;
  maxRows?: number;
  execution?: ExecutionOptions;
  /** Release server resources afterwards (closeOperation), default true. */
  close?: boolean;
}

export interface CollectedResult {
  columns: ResultColumn[];
  rows: ResultRow[];
}

/**
 * Runs a bounded statement (SHOW, DESCRIBE, DDL …) to completion and returns all rows.
 * Used by adapters for catalog navigation; works only through the SqlBackend interface.
 */
export type CollectBackend = Pick<SqlBackend, 'executeStatement' | 'getOperationStatus' | 'fetchResults' | 'closeOperation'>;

export async function collectStatement(
  backend: CollectBackend,
  sessionId: string,
  statement: string,
  o: CollectOptions,
): Promise<CollectedResult> {
  const clock = o.clock ?? realClock;
  const started = clock.now();
  const op = await backend.executeStatement(sessionId, statement, { ...o.execution, signal: o.signal });
  try {
    const status = await poll((s) => backend.getOperationStatus(sessionId, op.operationId, s), {
      until: (st) => TERMINAL_STATES.has(st.state) || st.resultsAvailable || !!st.detached,
      timeoutMs: o.timeoutMs,
      signal: o.signal,
      clock,
      backoff: o.backoff ?? { ...DEFAULT_BACKOFF, initialMs: 150 },
      timeoutMessage: `Zeitüberschreitung bei „${statement.slice(0, 60)}“.`,
    });
    if (status.state === 'failed') {
      throw new StatementExecutionError(status.detail ?? 'Statement fehlgeschlagen.', { details: statement });
    }
    if (status.state === 'cancelled' || status.state === 'closed') {
      throw new OperationCancelledError();
    }
    if (status.state === 'timeout') {
      throw new TimeoutError('Statement hat das Server-Timeout überschritten.');
    }
    const result: CollectedResult = { columns: [], rows: [] };
    if (status.detached && !status.resultsAvailable) {
      return result;
    }
    let token: string | undefined;
    let first = true;
    let attempt = 0;
    while (first || token !== undefined) {
      if (o.signal?.aborted) {
        throw new OperationCancelledError();
      }
      if (clock.now() - started > o.timeoutMs) {
        throw new TimeoutError(`Zeitüberschreitung beim Lesen von „${statement.slice(0, 60)}“.`);
      }
      const page = await backend.fetchResults(sessionId, op.operationId, token, o.signal);
      first = false;
      if (page.columns.length) {
        result.columns = page.columns;
      }
      result.rows.push(...page.rows);
      if (o.maxRows !== undefined && result.rows.length >= o.maxRows) {
        break;
      }
      token = page.nextPageToken;
      if (page.notReady || (page.rows.length === 0 && token !== undefined)) {
        await clock.sleep(Math.min(2000, 100 * Math.pow(1.5, attempt++)), o.signal);
      } else {
        attempt = 0;
      }
    }
    return result;
  } finally {
    if (o.close !== false && backend.closeOperation) {
      await backend.closeOperation(sessionId, op.operationId).catch(() => undefined);
    }
  }
}

/** First column of each row as string (SHOW CATALOGS / DATABASES / TABLES). */
export function firstColumn(r: CollectedResult): string[] {
  return r.rows.filter((row) => row.kind === '+I' || row.kind === '+U').map((row) => String(row.values[0]));
}

/**
 * Parses Flink's DESCRIBE output (name, type, null, key, extras, watermark). Column positions are
 * taken from the result schema names when present.
 */
export function parseDescribe(table: TableIdentifier, r: CollectedResult): TableSchema {
  const names = r.columns.map((c) => c.name.toLowerCase());
  const idx = (n: string, fallback: number): number => {
    const i = names.indexOf(n);
    return i >= 0 ? i : fallback;
  };
  const iName = idx('name', 0);
  const iType = idx('type', 1);
  const iNull = idx('null', 2);
  const iKey = idx('key', 3);
  const iExtras = idx('extras', 4);
  const iWm = idx('watermark', 5);
  const str = (v: unknown): string | undefined => (v === null || v === undefined || v === 'null' || v === '' ? undefined : String(v));
  return {
    table,
    columns: r.rows.map((row) => ({
      name: String(row.values[iName]),
      type: String(row.values[iType]),
      nullable: String(row.values[iNull]).toLowerCase() !== 'false',
      key: str(row.values[iKey]),
      extras: str(row.values[iExtras]),
      watermark: str(row.values[iWm]),
    })),
  };
}

export { realClock };
