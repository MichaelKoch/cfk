import type {
  BackendCapabilities,
  BackendType,
  Catalog,
  ConnectionStatus,
  Database,
  ExecutionOptions,
  OperationStatus,
  QueryResultPage,
  SessionOptions,
  SqlOperation,
  SqlSession,
  StatementSummary,
  Table,
  TableIdentifier,
  TableSchema,
} from './types';

/**
 * The only interface commands, explorer and webviews may use to talk to a SQL backend.
 * Adapters translate between this model and their wire format; wire types never leave the adapter.
 */
export interface SqlBackend {
  readonly type: BackendType;
  readonly connectionName: string;

  /**
   * Static capabilities; may be refined by testConnection() (capability detection).
   * Callers must not assume anything not flagged here.
   */
  capabilities(): BackendCapabilities;

  testConnection(signal?: AbortSignal): Promise<ConnectionStatus>;

  openSession(options?: SessionOptions, signal?: AbortSignal): Promise<SqlSession>;
  closeSession(sessionId: string): Promise<void>;
  /** Keep a server-side session alive; no-op for client-side sessions. */
  heartbeat?(sessionId: string): Promise<void>;

  executeStatement(sessionId: string, statement: string, options?: ExecutionOptions): Promise<SqlOperation>;
  getOperationStatus(sessionId: string, operationId: string, signal?: AbortSignal): Promise<OperationStatus>;
  fetchResults(sessionId: string, operationId: string, pageToken?: string, signal?: AbortSignal): Promise<QueryResultPage>;
  cancelOperation(sessionId: string, operationId: string): Promise<void>;
  /** Release server resources of a finished operation (optional). */
  closeOperation?(sessionId: string, operationId: string): Promise<void>;

  listCatalogs(sessionId: string, signal?: AbortSignal): Promise<Catalog[]>;
  listDatabases(sessionId: string, catalog: string, signal?: AbortSignal): Promise<Database[]>;
  listTables(sessionId: string, catalog: string, database: string, signal?: AbortSignal): Promise<Table[]>;
  getTableSchema?(sessionId: string, table: TableIdentifier, signal?: AbortSignal): Promise<TableSchema>;

  /** Running / known statements (capability jobManagement). */
  listStatements?(signal?: AbortSignal): Promise<StatementSummary[]>;

  /** Free sockets, timers etc. Does not close sessions; use closeSession for that. */
  dispose(): void;
}
