// Translation SQL Gateway wire format -> common model.
import { BackendError, SessionNotFoundError, StatementExecutionError, errorForHttpStatus, type FlinkSqlError } from '../../core/errors';
import { makeDataType } from '../../core/flinkTypes';
import type { FlinkDataType, OperationState, OperationStatus, QueryResultPage, ResultColumn, RowKind, StatementSummary } from '../../core/types';
import type { FlinkJobsOverview, GwColumnInfo, GwFetchResultsResponse, GwLogicalType, GwRowKind } from './api';

const STATUS_MAP: Record<string, OperationState> = {
  INITIALIZED: 'pending',
  PENDING: 'pending',
  RUNNING: 'running',
  FINISHED: 'finished',
  CANCELED: 'cancelled',
  CLOSED: 'closed',
  ERROR: 'failed',
  TIMEOUT: 'timeout',
};

export function mapGatewayStatus(native: string, detail?: string): OperationStatus {
  const state = STATUS_MAP[native?.toUpperCase()] ?? 'unknown';
  return {
    state,
    // The gateway serves results (incl. streaming) once the operation is FINISHED.
    resultsAvailable: state === 'finished',
    nativeState: native,
    detail,
  };
}

export function mapGatewayType(t: GwLogicalType | undefined): FlinkDataType {
  if (!t) {
    return makeDataType({ root: 'UNKNOWN', nullable: true });
  }
  return makeDataType({
    root: t.type,
    nullable: t.nullable !== false,
    length: t.length ?? undefined,
    precision: t.precision ?? undefined,
    scale: t.scale ?? undefined,
    elementType: t.elementType ? mapGatewayType(t.elementType) : undefined,
    keyType: t.keyType ? mapGatewayType(t.keyType) : undefined,
    valueType: t.valueType ? mapGatewayType(t.valueType) : undefined,
    fields: t.fields?.map((f) => ({ name: f.name, type: mapGatewayType(f.fieldType), description: f.description })),
  });
}

export function mapGatewayColumns(cols: GwColumnInfo[] | undefined): ResultColumn[] {
  return (cols ?? []).map((c) => ({ name: c.name, type: mapGatewayType(c.logicalType), comment: c.comment ?? undefined }));
}

const ROW_KIND: Record<GwRowKind, RowKind> = {
  INSERT: '+I',
  UPDATE_BEFORE: '-U',
  UPDATE_AFTER: '+U',
  DELETE: '-D',
};

/** Extracts the numeric token from nextResultUri (".../result/<token>?rowFormat=JSON"). */
export function tokenFromUri(uri: string | null | undefined): string | undefined {
  if (!uri) {
    return undefined;
  }
  const m = /\/result\/(\d+)(?:\?|$)/.exec(uri);
  if (!m) {
    throw new BackendError('Unerwartetes Format von nextResultUri.', { details: uri });
  }
  return m[1];
}

export function mapGatewayPage(body: GwFetchResultsResponse): QueryResultPage {
  const next = tokenFromUri(body.nextResultUri);
  if (body.resultType === 'NOT_READY') {
    return { columns: [], rows: [], nextPageToken: next, notReady: true, hasRows: true };
  }
  const res = body.results ?? {};
  const rows = (res.data ?? []).map((r) => ({ kind: ROW_KIND[r.kind] ?? '+I', values: r.fields ?? [] }));
  return {
    columns: mapGatewayColumns(res.columns),
    rows,
    nextPageToken: body.resultType === 'EOS' ? undefined : next,
    notReady: false,
    // SUCCESS = DDL/SET (single "result: OK" row), SUCCESS_WITH_CONTENT = rows (v1 may omit it)
    hasRows: body.resultKind !== 'SUCCESS',
  };
}

/**
 * The gateway returns server exceptions as stack trace strings. Picks the deepest "Caused by"
 * (or the first exception line) as user message; the full text goes to the details.
 */
export function extractGatewayError(errors: string[] | undefined): { message: string; details: string } {
  const all = (errors ?? []).join('\n');
  const lines = all.split('\n').map((l) => l.trim());
  const causes = lines.filter((l) => l.startsWith('Caused by:')).map((l) => l.replace(/^Caused by:\s*/, ''));
  const candidates = causes.length ? causes : lines.filter((l) => /^[\w.$]+(Exception|Error)\b/.test(l) || /Exception:/.test(l));
  let msg = candidates.length ? candidates[candidates.length - 1] : (errors?.[0] ?? 'Unbekannter Fehler');
  // Strip Java class name prefix: "org.apache.flink.table.api.ValidationException: Object 'x' not found"
  msg = msg.replace(/^<?Exception on server side:\s*/, '').replace(/^([\w$]+\.)+[\w$]+:\s*/, '');
  return { message: msg.slice(0, 500), details: all };
}

const SESSION_GONE = /Session '?[0-9a-f-]{8,}'? does not exist|Can not find the session|session .* (not found|does not exist)/i;

export function mapGatewayHttpError(status: number, body: unknown, raw: string, method: string, path: string): FlinkSqlError {
  const errors = (body as { errors?: unknown })?.errors;
  const list = Array.isArray(errors) ? errors.map(String) : undefined;
  const { message, details } = extractGatewayError(list);
  const fullDetails = `${method} ${path} -> HTTP ${status}\n${details || raw.slice(0, 4000)}`;
  if (SESSION_GONE.test(details)) {
    return new SessionNotFoundError('Die SQL-Gateway-Session existiert nicht mehr. Eine neue Session wird benötigt.', {
      details: fullDetails,
      httpStatus: status,
    });
  }
  if (status === 400 || (status === 500 && list && /Exception/.test(details) && /operation|statement|sql/i.test(path))) {
    return new StatementExecutionError(message, { details: fullDetails, httpStatus: status });
  }
  return errorForHttpStatus(status, list ? message : undefined, fullDetails);
}

const JOB_STATE: Record<string, OperationState> = {
  INITIALIZING: 'pending',
  CREATED: 'pending',
  RUNNING: 'running',
  RESTARTING: 'running',
  RECONCILING: 'running',
  FAILING: 'running',
  CANCELLING: 'running',
  FINISHED: 'finished',
  FAILED: 'failed',
  CANCELED: 'cancelled',
  SUSPENDED: 'closed',
};

export function mapJobsOverview(body: FlinkJobsOverview): StatementSummary[] {
  return (body.jobs ?? []).map((j) => ({
    id: j.jid,
    statement: j.name,
    state: JOB_STATE[j.state] ?? 'unknown',
    nativeState: j.state,
    createdAt: j['start-time'] ? new Date(j['start-time']).toISOString() : undefined,
  }));
}
