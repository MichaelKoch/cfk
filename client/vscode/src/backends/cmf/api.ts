// Wire types of the Confluent Manager for Apache Flink (CMF) 2.5.1 REST API, SQL subset.
// Source: CMF OpenAPI spec apispec-v1.yml (docs.confluent.io/cp-flink/current/clients-api/rest.html)
// cross-checked against responses recorded from CMF 2.5.1 (test/fixtures/cmf). Internal to this adapter.

export const CMF_API_PREFIX = '/cmf/api/v1';
export const CMF_API_VERSION = 'cmf.confluent.io/v1';

/** RestError: {"errors":[{"message":"..."}]} */
export interface CmfRestError {
  errors?: { message?: string }[];
}

export interface CmfSystemInformation {
  status?: { version?: string; revision?: string; authorizationMode?: string };
}

export interface CmfDataType {
  type: string;
  nullable: boolean;
  length?: number | null;
  precision?: number | null;
  scale?: number | null;
  keyType?: CmfDataType | null;
  valueType?: CmfDataType | null;
  elementType?: CmfDataType | null;
  fields?: { name: string; fieldType: CmfDataType; description?: string | null }[] | null;
  resolution?: string | null;
  fractionalPrecision?: number | null;
}

export interface CmfResultSchema {
  columns: { name: string; type: CmfDataType }[];
}

/** One result row: op = Flink RowKind byte (0 +I, 1 -U, 2 +U, 3 -D), row = field values. */
export interface CmfResultRow {
  op?: number;
  row: unknown[];
}

export interface CmfStatementResult {
  apiVersion?: string;
  kind?: string;
  metadata: { creationTimestamp?: string; annotations?: Record<string, string> & { nextPageToken?: string } };
  results: { data?: CmfResultRow[] };
}

/** Lifecycle phases (phaseParam enum): PENDING, RUNNING, COMPLETED, DELETING, FAILING, FAILED, STOPPED */
export type CmfPhase = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'DELETING' | 'FAILING' | 'FAILED' | 'STOPPED';

export interface CmfStatement {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    creationTimestamp?: string;
    updateTimestamp?: string;
    uid?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  spec: {
    statement: string;
    computePoolName: string;
    properties?: Record<string, string>;
    flinkConfiguration?: Record<string, string>;
    parallelism?: number;
    stopped?: boolean;
  };
  status?: {
    phase: CmfPhase | string;
    detail?: string | null;
    traits?: {
      sqlKind?: string;
      isBounded?: boolean;
      isAppendOnly?: boolean;
      upsertColumns?: number[] | null;
      schema?: CmfResultSchema | null;
    } | null;
    warning?: string | null;
  };
  /** Inline result of non-SELECT statements with output (SHOW, DESCRIBE …). */
  result?: CmfStatementResult | null;
}

export interface CmfStatementsPage {
  items?: CmfStatement[];
  metadata?: { size?: number };
}

export interface CmfEnvironment {
  name?: string;
  metadata?: { name?: string };
}

export interface CmfComputePool {
  metadata: { name: string };
  spec?: { type?: string; clusterSpec?: { flinkVersion?: string } };
  status?: { phase?: string };
}

export interface CmfEnvironmentCatalog {
  name: string;
  databases: { name: string; creationTimestamp?: string }[];
}

export interface CmfKafkaCatalog {
  metadata: { name: string };
  status?: { environmentsWithAccess?: string[] };
}
export interface CmfKafkaCatalogsPage {
  items?: CmfKafkaCatalog[];
}

export interface CmfKafkaDatabase {
  metadata: { name: string };
  spec?: { ddlEnvironments?: string[] };
  status?: { environmentsWithAccess?: string[] };
}
export interface CmfKafkaDatabasesPage {
  items?: CmfKafkaDatabase[];
}
