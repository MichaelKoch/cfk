// Wire types of the Apache Flink SQL Gateway REST API (v1–v4) and the Flink REST API (jobs).
// Source: docs/static/generated/rest_v{1..4}_sql_gateway.yml and the serializers in
// flink-table/flink-sql-gateway/.../rest/serde (ResultInfoSerializer, LogicalTypeJsonSerializer,
// FetchResultsResponseBodySerializer). Internal to this adapter.

export interface GwApiVersionsResponse {
  versions: string[];
}

export interface GwInfoResponse {
  productName: string;
  version: string;
}

export interface GwOpenSessionRequest {
  sessionName?: string;
  properties?: Record<string, string>;
}
export interface GwOpenSessionResponse {
  sessionHandle: string;
}

export interface GwExecuteStatementRequest {
  statement: string;
  executionTimeout?: number;
  executionConfig?: Record<string, string>;
}
export interface GwExecuteStatementResponse {
  operationHandle: string;
}

/** INITIALIZED, PENDING, RUNNING, FINISHED, CANCELED, CLOSED, ERROR, TIMEOUT */
export interface GwOperationStatusResponse {
  status: string;
}

export interface GwLogicalType {
  type: string;
  nullable?: boolean;
  length?: number;
  precision?: number;
  scale?: number;
  keyType?: GwLogicalType;
  valueType?: GwLogicalType;
  elementType?: GwLogicalType;
  fields?: { name: string; fieldType: GwLogicalType; description?: string }[];
  resolution?: string;
  fractionalPrecision?: number;
}

export interface GwColumnInfo {
  name: string;
  logicalType: GwLogicalType;
  comment?: string | null;
}

export type GwRowKind = 'INSERT' | 'UPDATE_BEFORE' | 'UPDATE_AFTER' | 'DELETE';

export interface GwResultInfo {
  columns?: GwColumnInfo[];
  /** v2+: JSON or PLAIN_TEXT; absent in v1 (always JSON). */
  rowFormat?: 'JSON' | 'PLAIN_TEXT';
  data?: { kind: GwRowKind; fields: unknown[] }[];
}

export interface GwFetchResultsResponse {
  resultType: 'NOT_READY' | 'PAYLOAD' | 'EOS';
  isQueryResult?: boolean;
  jobID?: string;
  resultKind?: 'SUCCESS' | 'SUCCESS_WITH_CONTENT';
  results?: GwResultInfo;
  /** Relative URI of the next batch; absent/null at end of stream. */
  nextResultUri?: string | null;
}

/** Flink REST error body: {"errors": ["Internal server error.", "<Exception on server side: …>"]} */
export interface GwErrorResponse {
  errors?: string[];
}

/** Flink REST API GET /jobs/overview */
export interface FlinkJobsOverview {
  jobs: { jid: string; name: string; state: string; 'start-time'?: number; 'end-time'?: number; duration?: number }[];
}
