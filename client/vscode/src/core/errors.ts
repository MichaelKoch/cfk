import type { CapabilityName } from './types';

/**
 * Base class of all typed errors. `message` is user facing (German, short, no secrets);
 * `details` is technical context for the output channel and is redacted before logging.
 */
export abstract class FlinkSqlError extends Error {
  abstract readonly code: string;
  readonly details?: string;
  readonly httpStatus?: number;

  constructor(message: string, opts: { details?: string; httpStatus?: number; cause?: unknown } = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = new.target.name;
    this.details = opts.details;
    this.httpStatus = opts.httpStatus;
  }
}

export class AuthenticationError extends FlinkSqlError {
  readonly code = 'authentication';
}
export class AuthorizationError extends FlinkSqlError {
  readonly code = 'authorization';
}
export class ConnectionError extends FlinkSqlError {
  readonly code: string = 'connection';
}
/** The server-side session is gone (expired, closed, server restarted). */
export class SessionNotFoundError extends ConnectionError {
  override readonly code = 'session-not-found';
}
export class TimeoutError extends FlinkSqlError {
  readonly code = 'timeout';
}
export class ApiVersionError extends FlinkSqlError {
  readonly code = 'api-version';
}
export class InvalidConfigurationError extends FlinkSqlError {
  readonly code = 'invalid-configuration';
}
export class StatementExecutionError extends FlinkSqlError {
  readonly code = 'statement-execution';
}
export class OperationCancelledError extends FlinkSqlError {
  readonly code = 'cancelled';
  constructor(message = 'Die Operation wurde abgebrochen.', opts: { details?: string } = {}) {
    super(message, opts);
  }
}
/** Unexpected server answer (5xx, malformed body). */
export class BackendError extends FlinkSqlError {
  readonly code = 'backend';
}

const CAPABILITY_MESSAGES: Record<CapabilityName, string> = {
  sessions: 'Dieses Backend unterstützt keine serverseitigen SQL-Sessions.',
  cancelOperation: 'Dieses Backend unterstützt das Abbrechen von SQL-Statements nicht.',
  pagination: 'Dieses Backend unterstützt keine paginierten Ergebnisse.',
  catalogs: 'Dieses Backend unterstützt keine Katalognavigation.',
  tableSchemas: 'Dieses Backend kann keine Tabellenschemas abrufen.',
  explain: 'Dieses Backend unterstützt EXPLAIN-Statements nicht.',
  jobManagement: 'Dieses Backend kann laufende Statements bzw. Jobs nicht auflisten.',
  streamingResults: 'Dieses Backend unterstützt keine inkrementellen Streaming-Ergebnisse.',
};

export function capabilityMessage(cap: CapabilityName): string {
  return CAPABILITY_MESSAGES[cap];
}

export class UnsupportedCapabilityError extends FlinkSqlError {
  readonly code = 'unsupported-capability';
  readonly capability: CapabilityName;
  constructor(capability: CapabilityName, details?: string) {
    super(capabilityMessage(capability), { details });
    this.capability = capability;
  }
}

export function isFlinkSqlError(e: unknown): e is FlinkSqlError {
  return e instanceof FlinkSqlError;
}

export function isAbortError(e: unknown): boolean {
  return (
    e instanceof OperationCancelledError ||
    (e instanceof Error && (e.name === 'AbortError' || (e as { code?: string }).code === 'ABORT_ERR'))
  );
}

/** Converts anything thrown into a typed error with a user-facing message. */
export function toFlinkSqlError(e: unknown): FlinkSqlError {
  if (e instanceof FlinkSqlError) {
    return e;
  }
  if (isAbortError(e)) {
    return new OperationCancelledError();
  }
  const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return new BackendError('Unerwarteter Fehler. Details im Ausgabe-Kanal „Flink SQL“.', { details: msg, cause: e });
}

/** Maps an HTTP status of a failed request to a typed error (adapters may refine). */
export function errorForHttpStatus(status: number, serverMessage: string | undefined, details: string): FlinkSqlError {
  const suffix = serverMessage ? ` ${serverMessage}` : '';
  if (status === 401) {
    return new AuthenticationError('Anmeldung fehlgeschlagen: Zugangsdaten fehlen oder sind ungültig.', { details, httpStatus: status });
  }
  if (status === 403) {
    return new AuthorizationError('Keine Berechtigung für diese Aktion.' + suffix, { details, httpStatus: status });
  }
  if (status === 408 || status === 504) {
    return new TimeoutError('Zeitüberschreitung beim Server.' + suffix, { details, httpStatus: status });
  }
  if (status >= 500) {
    return new BackendError(`Serverfehler (HTTP ${status}).` + suffix, { details, httpStatus: status });
  }
  return new StatementExecutionError(`Anfrage abgelehnt (HTTP ${status}).` + suffix, { details, httpStatus: status });
}
