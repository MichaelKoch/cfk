// Explicit translation layer CMF 2.5.1 wire format -> common model.
import {
  AuthenticationError,
  AuthorizationError,
  BackendError,
  InvalidConfigurationError,
  StatementExecutionError,
  TimeoutError,
  type FlinkSqlError,
} from '../../core/errors';
import { makeDataType } from '../../core/flinkTypes';
import type {
  FlinkDataType,
  OperationState,
  OperationStatus,
  QueryResultPage,
  ResultColumn,
  ResultRow,
  RowKind,
  StatementSummary,
} from '../../core/types';
import type { CmfDataType, CmfRestError, CmfResultSchema, CmfStatement, CmfStatementResult } from './api';

// ---- Status -------------------------------------------------------------------------------

const PHASE_MAP: Record<string, OperationState> = {
  PENDING: 'pending',
  RUNNING: 'running',
  COMPLETED: 'finished',
  DELETING: 'closed',
  FAILING: 'failed',
  FAILED: 'failed',
  STOPPED: 'cancelled',
};

/** sqlKind values whose results are read from the /results endpoint (interactive statements). */
export function isInteractive(sqlKind: string | undefined): boolean {
  return sqlKind === 'SELECT';
}

export function mapCmfStatus(stmt: CmfStatement): OperationStatus {
  const phase = (stmt.status?.phase ?? '').toUpperCase();
  const state = PHASE_MAP[phase] ?? 'unknown';
  const traits = stmt.status?.traits ?? undefined;
  const sqlKind = traits?.sqlKind;
  const interactive = isInteractive(sqlKind);
  const hasInlineResult = !!stmt.result;
  let resultsAvailable = false;
  if (state === 'finished') {
    resultsAvailable = true;
  } else if (state === 'running' && interactive) {
    // SELECT results are served while the job runs (streaming).
    resultsAvailable = true;
  }
  const detached = state === 'running' && !!sqlKind && !interactive && !hasInlineResult;
  const detail = [stmt.status?.detail, stmt.status?.warning].filter((s): s is string => !!s).join(' ');
  return {
    state,
    resultsAvailable,
    bounded: traits?.isBounded ?? undefined,
    detached,
    detail: detail || undefined,
    nativeState: stmt.status?.phase ?? '',
  };
}

export function mapCmfStatementSummary(s: CmfStatement): StatementSummary {
  const st = mapCmfStatus(s);
  return {
    id: s.metadata.name,
    statement: s.spec?.statement,
    state: st.state,
    nativeState: st.nativeState,
    detail: st.detail,
    createdAt: s.metadata.creationTimestamp,
  };
}

// ---- Data types / schema ------------------------------------------------------------------

const n = (v: number | null | undefined): number | undefined => (v === null || v === undefined ? undefined : v);

export function mapCmfDataType(t: CmfDataType | null | undefined): FlinkDataType {
  if (!t) {
    return makeDataType({ root: 'UNKNOWN', nullable: true });
  }
  return makeDataType({
    root: t.type,
    nullable: t.nullable !== false,
    length: n(t.length),
    precision: n(t.precision),
    scale: n(t.scale),
    elementType: t.elementType ? mapCmfDataType(t.elementType) : undefined,
    keyType: t.keyType ? mapCmfDataType(t.keyType) : undefined,
    valueType: t.valueType ? mapCmfDataType(t.valueType) : undefined,
    fields: t.fields?.length
      ? t.fields.map((f) => ({ name: f.name, type: mapCmfDataType(f.fieldType), description: f.description ?? undefined }))
      : undefined,
  });
}

export function mapCmfSchema(schema: CmfResultSchema | null | undefined): ResultColumn[] {
  return (schema?.columns ?? []).map((c) => ({ name: c.name, type: mapCmfDataType(c.type) }));
}

// ---- Rows / pagination --------------------------------------------------------------------

const OP_KIND: Record<number, RowKind> = { 0: '+I', 1: '-U', 2: '+U', 3: '-D' };

export function mapCmfRows(result: CmfStatementResult | null | undefined): ResultRow[] {
  return (result?.results?.data ?? []).map((r) => ({ kind: OP_KIND[r.op ?? 0] ?? '+I', values: Array.isArray(r.row) ? r.row : [] }));
}

/**
 * CMF pagination: the first request has no token; every response carries
 * metadata.annotations.nextPageToken. An empty token means the result is exhausted
 * (CMF rejects follow-up requests without a token). The common page token is the CMF token.
 */
export function cmfNextToken(result: CmfStatementResult | null | undefined): string | undefined {
  const t = result?.metadata?.annotations?.nextPageToken;
  return t ? t : undefined;
}

export function mapCmfResultPage(columns: ResultColumn[], result: CmfStatementResult | null | undefined, paged: boolean): QueryResultPage {
  return {
    columns,
    rows: mapCmfRows(result),
    nextPageToken: paged ? cmfNextToken(result) : undefined,
    notReady: false,
    hasRows: true,
  };
}

// ---- Errors -------------------------------------------------------------------------------

export function cmfErrorMessage(body: unknown): string | undefined {
  const errs = (body as CmfRestError | undefined)?.errors;
  if (!Array.isArray(errs)) {
    return undefined;
  }
  const msgs = errs.map((e) => e?.message).filter((m): m is string => !!m);
  return msgs.length ? msgs.join(' ') : undefined;
}

/** Error mapper for CmfRestSqlBackend's HttpClient. */
export function mapCmfHttpError(status: number, body: unknown, raw: string, method: string, path: string): FlinkSqlError {
  const serverMsg = cmfErrorMessage(body);
  const details = `${method} ${path} -> HTTP ${status}: ${raw.slice(0, 4000)}`;
  const msg = serverMsg ?? `HTTP ${status}`;
  const opts = { details, httpStatus: status };
  switch (status) {
    case 401:
      return new AuthenticationError('Anmeldung bei CMF fehlgeschlagen: Zugangsdaten fehlen oder sind ungültig.', opts);
    case 403:
      return new AuthorizationError(`Keine Berechtigung in CMF: ${msg}`, opts);
    case 404:
      if (/\/environments\/[^/]+$/.test(path) || /Environment .* not found/i.test(msg)) {
        return new InvalidConfigurationError(`CMF Environment nicht gefunden: ${msg}`, opts);
      }
      return new StatementExecutionError(`Nicht gefunden: ${msg}`, opts);
    case 408:
    case 504:
      return new TimeoutError(`Zeitüberschreitung bei CMF: ${msg}`, opts);
    case 409:
      return new StatementExecutionError(`Konflikt: ${msg}`, opts);
    case 410:
      return new StatementExecutionError('Die Ergebnisse sind nicht mehr verfügbar (abgelaufen).', opts);
    case 400:
    case 422:
      return new StatementExecutionError(`CMF hat das Statement abgelehnt: ${msg}`, opts);
    default:
      if (status >= 500) {
        return new BackendError(`CMF-Serverfehler (HTTP ${status}): ${msg}`, opts);
      }
      return new StatementExecutionError(`CMF-Anfrage fehlgeschlagen: ${msg}`, opts);
  }
}

/** 409 on POST /statements because the name is taken (vs. e.g. compute pool not ready). */
export function isNameConflict(e: FlinkSqlError): boolean {
  return e.httpStatus === 409 && /already exists/i.test(e.details ?? e.message);
}
