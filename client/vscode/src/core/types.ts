// Backend-neutral model shared by commands, explorer, webviews and all SqlBackend adapters.
// Nothing in here may reference a concrete backend's wire format.

export type BackendType = 'cmf-rest-sql' | 'flink-sql-gateway';

export const BACKEND_TYPES: readonly BackendType[] = ['cmf-rest-sql', 'flink-sql-gateway'];

export const BACKEND_LABELS: Record<BackendType, string> = {
  'cmf-rest-sql': 'CMF REST SQL',
  'flink-sql-gateway': 'SQL Gateway',
};

/** Feature switches of a backend; the UI hides or disables what is false and explains why. */
export interface BackendCapabilities {
  /** Server-side sessions with state (SET/USE persist between statements). */
  sessions: boolean;
  cancelOperation: boolean;
  pagination: boolean;
  catalogs: boolean;
  tableSchemas: boolean;
  explain: boolean;
  /** Listing running statements / jobs. */
  jobManagement: boolean;
  /** Incremental results of unbounded (streaming) queries. */
  streamingResults: boolean;
}

export type CapabilityName = keyof BackendCapabilities;

export interface ConnectionStatus {
  ok: boolean;
  /** Short human readable summary, e.g. "CMF 2.5.1" or "Flink 1.20.1, REST API v3". */
  message: string;
  serverVersion?: string;
  apiVersion?: string;
  capabilities: BackendCapabilities;
  latencyMs: number;
}

export interface SessionOptions {
  /** Display name for the session (if the backend supports naming). */
  name?: string;
  /** Initial session properties (e.g. table.local-time-zone). */
  properties?: Record<string, string>;
  defaultCatalog?: string;
  defaultDatabase?: string;
}

export interface SqlSession {
  id: string;
  /** True if the session lives on the server; false if the adapter emulates it client-side. */
  serverSide: boolean;
  createdAt: number;
  properties: Record<string, string>;
}

export interface ExecutionOptions {
  /** Extra Flink configuration for this statement only. */
  executionConfig?: Record<string, string>;
  /** Server-side execution timeout, if supported. */
  executionTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface SqlOperation {
  sessionId: string;
  operationId: string;
  statement: string;
  submittedAt: number;
}

export type OperationState =
  | 'pending'
  | 'running'
  | 'finished'
  | 'failed'
  | 'cancelled'
  | 'closed'
  | 'timeout'
  | 'unknown';

export const TERMINAL_STATES: ReadonlySet<OperationState> = new Set([
  'finished',
  'failed',
  'cancelled',
  'closed',
  'timeout',
]);

export interface OperationStatus {
  state: OperationState;
  /** Results can be fetched now (may be true while still running, e.g. streaming SELECT). */
  resultsAvailable: boolean;
  /** Whether the result is bounded; undefined if unknown yet. */
  bounded?: boolean;
  /**
   * The statement keeps running as a background job without results for the client
   * (e.g. a streaming INSERT). Callers stop waiting and report the job as submitted.
   */
  detached?: boolean;
  /** Backend detail message, e.g. an error description. Never contains secrets. */
  detail?: string;
  /** Backend native status string, for diagnostics only. */
  nativeState: string;
}

/** Flink SQL logical type, normalised from the backends' JSON type representation. */
export interface FlinkDataType {
  /** Type root, e.g. INTEGER, VARCHAR, DECIMAL, ROW, ARRAY, MAP, TIMESTAMP_WITHOUT_TIME_ZONE. */
  root: string;
  nullable: boolean;
  length?: number;
  precision?: number;
  scale?: number;
  elementType?: FlinkDataType;
  keyType?: FlinkDataType;
  valueType?: FlinkDataType;
  fields?: { name: string; type: FlinkDataType; description?: string }[];
  /** SQL rendering, e.g. "DECIMAL(10, 2) NOT NULL". */
  display: string;
}

export interface ResultColumn {
  name: string;
  type: FlinkDataType;
  comment?: string;
}

export type RowKind = '+I' | '-U' | '+U' | '-D';

export interface ResultRow {
  kind: RowKind;
  /** Cell values; strings, numbers, booleans, null or nested JSON for complex types. */
  values: unknown[];
}

export interface QueryResultPage {
  columns: ResultColumn[];
  rows: ResultRow[];
  /** Opaque token for the next page; undefined when the result is exhausted. */
  nextPageToken?: string;
  /** True if the backend had no data ready yet; poll again with the same token. */
  notReady: boolean;
  /** True if the statement returns rows at all (SELECT, SHOW, DESCRIBE …). */
  hasRows: boolean;
}

export interface Catalog {
  name: string;
}
export interface Database {
  catalog: string;
  name: string;
}
export interface Table {
  catalog: string;
  database: string;
  name: string;
  kind?: 'table' | 'view';
}
export interface TableIdentifier {
  catalog: string;
  database: string;
  table: string;
}
export interface TableSchema {
  table: TableIdentifier;
  columns: { name: string; type: string; nullable: boolean; key?: string; extras?: string; watermark?: string }[];
}

/** A statement / job known to the backend (job management). */
export interface StatementSummary {
  id: string;
  statement?: string;
  state: OperationState;
  nativeState: string;
  detail?: string;
  createdAt?: string;
}
