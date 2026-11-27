import type { SqlBackend } from '../../core/backend';
import { collectStatement, firstColumn, parseDescribe } from '../../core/collect';
import type { ConnectionConfig } from '../../core/config';
import { SessionNotFoundError, StatementExecutionError, UnsupportedCapabilityError } from '../../core/errors';
import type { HttpClient } from '../../core/http';
import type { Logger } from '../../core/logger';
import type { Clock } from '../../core/polling';
import { quoteIdent } from '../../core/sqlText';
import type {
  BackendCapabilities,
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
} from '../../core/types';
import type {
  FlinkJobsOverview,
  GwApiVersionsResponse,
  GwErrorResponse,
  GwExecuteStatementRequest,
  GwExecuteStatementResponse,
  GwFetchResultsResponse,
  GwInfoResponse,
  GwOpenSessionRequest,
  GwOpenSessionResponse,
  GwOperationStatusResponse,
} from './api';
import { extractGatewayError, mapGatewayPage, mapGatewayStatus, mapJobsOverview } from './mapping';
import { chooseVersion, featuresFor, parseFlinkVersion, sqlFeaturesFor, type FlinkVersion, type GwApiVersion } from './versions';

export interface GatewayDeps {
  config: ConnectionConfig;
  http: HttpClient;
  /** Client for the Flink REST API (restApiUrl), if configured. */
  restHttp?: HttpClient;
  logger: Logger;
  clock?: Clock;
}

interface Detected {
  version: GwApiVersion;
  serverVersions: string[];
  productName?: string;
  flinkVersion?: string;
  parsedFlink?: FlinkVersion;
}

const enc = encodeURIComponent;

/** Apache Flink SQL Gateway REST API adapter (API v1–v4 with version detection). */
export class FlinkSqlGatewayBackend implements SqlBackend {
  readonly type = 'flink-sql-gateway' as const;
  private detected?: Promise<Detected>;

  constructor(private readonly d: GatewayDeps) {}

  get connectionName(): string {
    return this.d.config.name;
  }

  capabilities(): BackendCapabilities {
    return {
      sessions: true,
      cancelOperation: true,
      pagination: true,
      catalogs: true,
      tableSchemas: true,
      explain: true,
      jobManagement: !!this.d.restHttp,
      streamingResults: true,
    };
  }

  /** Detects the REST API version once (GET /api_versions, GET /{v}/info). */
  private detect(signal?: AbortSignal): Promise<Detected> {
    if (!this.detected) {
      this.detected = (async () => {
        const res = await this.d.http.request<GwApiVersionsResponse>('GET', '/api_versions', { signal });
        const serverVersions = Array.isArray(res.body?.versions) ? res.body.versions : [];
        const version = chooseVersion(serverVersions, this.d.config.gateway?.apiVersion ?? 'auto');
        const info = await this.d.http
          .request<GwInfoResponse>('GET', `/${version}/info`, { signal })
          .then((r) => r.body)
          .catch((e) => {
            this.d.logger.warn(`GET /${version}/info fehlgeschlagen: ${String(e)}`);
            return undefined;
          });
        const det: Detected = {
          version,
          serverVersions,
          productName: info?.productName,
          flinkVersion: info?.version,
          parsedFlink: parseFlinkVersion(info?.version),
        };
        this.d.logger.info(
          `SQL Gateway „${this.d.config.name}“: ${det.productName ?? 'Flink'} ${det.flinkVersion ?? '?'}, API ${version} (Server: ${serverVersions.join(', ')})`,
        );
        return det;
      })();
      // Allow retry after failures (e.g. server not up yet).
      this.detected.catch(() => (this.detected = undefined));
    }
    return this.detected;
  }

  private async v(signal?: AbortSignal): Promise<GwApiVersion> {
    return (await this.detect(signal)).version;
  }

  async testConnection(signal?: AbortSignal): Promise<ConnectionStatus> {
    const t0 = Date.now();
    this.detected = undefined;
    const det = await this.detect(signal);
    let jobs = '';
    if (this.d.restHttp) {
      await this.d.restHttp.request('GET', '/overview', { signal });
      jobs = ' · Flink REST erreichbar';
    }
    return {
      ok: true,
      message: `${det.productName ?? 'Flink'} ${det.flinkVersion ?? ''} · REST API ${det.version}${jobs}`.replace(/\s+/g, ' '),
      serverVersion: det.flinkVersion,
      apiVersion: det.version,
      capabilities: this.capabilities(),
      latencyMs: Date.now() - t0,
    };
  }

  async openSession(options: SessionOptions = {}, signal?: AbortSignal): Promise<SqlSession> {
    const v = await this.v(signal);
    const g = this.d.config.gateway ?? {};
    const properties = { ...(g.sessionProperties ?? {}), ...(options.properties ?? {}) };
    const body: GwOpenSessionRequest = { sessionName: options.name ?? g.sessionName, properties };
    const res = await this.d.http.request<GwOpenSessionResponse>('POST', `/${v}/sessions`, { body, signal });
    const id = res.body?.sessionHandle;
    if (!id) {
      throw new StatementExecutionError('Der SQL Gateway hat keine Session-ID geliefert.');
    }
    const session: SqlSession = { id, serverSide: true, createdAt: Date.now(), properties };
    try {
      if (options.defaultCatalog) {
        await this.runQuiet(id, `USE CATALOG ${quoteIdent(options.defaultCatalog)}`, signal);
      }
      if (options.defaultDatabase) {
        await this.runQuiet(id, `USE ${quoteIdent(options.defaultDatabase)}`, signal);
      }
    } catch (e) {
      await this.closeSession(id).catch(() => undefined);
      throw e;
    }
    return session;
  }

  async closeSession(sessionId: string): Promise<void> {
    const v = await this.v();
    try {
      await this.d.http.request('DELETE', `/${v}/sessions/${enc(sessionId)}`, { allowStatus: [404] });
    } catch (e) {
      if (!(e instanceof SessionNotFoundError)) {
        throw e;
      }
    }
  }

  async heartbeat(sessionId: string): Promise<void> {
    const v = await this.v();
    await this.d.http.request('POST', `/${v}/sessions/${enc(sessionId)}/heartbeat`, { body: {} });
  }

  async executeStatement(sessionId: string, statement: string, options: ExecutionOptions = {}): Promise<SqlOperation> {
    const v = await this.v(options.signal);
    const body: GwExecuteStatementRequest = { statement };
    if (options.executionTimeoutMs) {
      body.executionTimeout = options.executionTimeoutMs;
    }
    if (options.executionConfig && Object.keys(options.executionConfig).length) {
      body.executionConfig = options.executionConfig;
    }
    const res = await this.d.http.request<GwExecuteStatementResponse>('POST', `/${v}/sessions/${enc(sessionId)}/statements`, {
      body,
      signal: options.signal,
    });
    if (!res.body?.operationHandle) {
      throw new StatementExecutionError('Der SQL Gateway hat keine Operation-ID geliefert.');
    }
    return { sessionId, operationId: res.body.operationHandle, statement, submittedAt: Date.now() };
  }

  async getOperationStatus(sessionId: string, operationId: string, signal?: AbortSignal): Promise<OperationStatus> {
    const v = await this.v(signal);
    const res = await this.d.http.request<GwOperationStatusResponse>(
      'GET',
      `/${v}/sessions/${enc(sessionId)}/operations/${enc(operationId)}/status`,
      { signal },
    );
    const status = mapGatewayStatus(res.body?.status ?? '');
    if (status.state === 'failed') {
      status.detail = await this.errorDetail(v, sessionId, operationId, signal);
    }
    return status;
  }

  /** The status endpoint has no error text; fetching results of a failed operation returns it. */
  private async errorDetail(v: GwApiVersion, sessionId: string, operationId: string, signal?: AbortSignal): Promise<string> {
    try {
      const res = await this.d.http.request<GwErrorResponse>('GET', this.resultPath(v, sessionId, operationId, '0'), {
        signal,
        allowStatus: [400, 404, 500],
      });
      const { message, details } = extractGatewayError(res.body?.errors);
      this.d.logger.error(`Operation ${operationId} fehlgeschlagen:\n${details}`);
      return message;
    } catch (e) {
      return e instanceof Error ? e.message : 'Statement fehlgeschlagen.';
    }
  }

  private resultPath(v: GwApiVersion, sessionId: string, operationId: string, token: string): string {
    return `/${v}/sessions/${enc(sessionId)}/operations/${enc(operationId)}/result/${enc(token)}`;
  }

  async fetchResults(sessionId: string, operationId: string, pageToken?: string, signal?: AbortSignal): Promise<QueryResultPage> {
    const v = await this.v(signal);
    const token = pageToken ?? '0';
    if (!/^\d+$/.test(token)) {
      throw new StatementExecutionError('Ungültiges Page-Token.');
    }
    const res = await this.d.http.request<GwFetchResultsResponse>('GET', this.resultPath(v, sessionId, operationId, token), {
      signal,
      query: featuresFor(v).rowFormatParam ? { rowFormat: 'JSON' } : undefined,
    });
    return mapGatewayPage(res.body);
  }

  async cancelOperation(sessionId: string, operationId: string): Promise<void> {
    const v = await this.v();
    await this.d.http.request('POST', `/${v}/sessions/${enc(sessionId)}/operations/${enc(operationId)}/cancel`, { body: {} });
  }

  async closeOperation(sessionId: string, operationId: string): Promise<void> {
    const v = await this.v();
    await this.d.http.request('DELETE', `/${v}/sessions/${enc(sessionId)}/operations/${enc(operationId)}/close`, {
      allowStatus: [404],
    });
  }

  private collect(sessionId: string, sql: string, signal?: AbortSignal) {
    return collectStatement(this, sessionId, sql, { timeoutMs: Math.max(this.d.config.requestTimeout * 2, 60000), signal, clock: this.d.clock });
  }

  private async runQuiet(sessionId: string, sql: string, signal?: AbortSignal): Promise<void> {
    await this.collect(sessionId, sql, signal);
  }

  async listCatalogs(sessionId: string, signal?: AbortSignal): Promise<Catalog[]> {
    return firstColumn(await this.collect(sessionId, 'SHOW CATALOGS', signal)).map((name) => ({ name }));
  }

  async listDatabases(sessionId: string, catalog: string, signal?: AbortSignal): Promise<Database[]> {
    const det = await this.detect(signal);
    let names: string[];
    if (sqlFeaturesFor(det.parsedFlink).showDatabasesFrom) {
      names = firstColumn(await this.collect(sessionId, `SHOW DATABASES FROM ${quoteIdent(catalog)}`, signal));
    } else {
      // Flink < 1.19: switch the session's catalog temporarily and restore it afterwards.
      const current = firstColumn(await this.collect(sessionId, 'SHOW CURRENT CATALOG', signal))[0];
      await this.runQuiet(sessionId, `USE CATALOG ${quoteIdent(catalog)}`, signal);
      try {
        names = firstColumn(await this.collect(sessionId, 'SHOW DATABASES', signal));
      } finally {
        if (current && current !== catalog) {
          await this.runQuiet(sessionId, `USE CATALOG ${quoteIdent(current)}`).catch(() => undefined);
        }
      }
    }
    return names.map((name) => ({ catalog, name }));
  }

  async listTables(sessionId: string, catalog: string, database: string, signal?: AbortSignal): Promise<Table[]> {
    const names = firstColumn(await this.collect(sessionId, `SHOW TABLES FROM ${quoteIdent(catalog)}.${quoteIdent(database)}`, signal));
    return names.map((name) => ({ catalog, database, name }));
  }

  async getTableSchema(sessionId: string, t: TableIdentifier, signal?: AbortSignal): Promise<TableSchema> {
    const r = await this.collect(sessionId, `DESCRIBE ${quoteIdent(t.catalog)}.${quoteIdent(t.database)}.${quoteIdent(t.table)}`, signal);
    return parseDescribe(t, r);
  }

  async listStatements(signal?: AbortSignal): Promise<StatementSummary[]> {
    if (!this.d.restHttp) {
      throw new UnsupportedCapabilityError('jobManagement', 'restApiUrl ist nicht konfiguriert.');
    }
    const res = await this.d.restHttp.request<FlinkJobsOverview>('GET', '/jobs/overview', { signal });
    return mapJobsOverview(res.body);
  }

  dispose(): void {
    this.d.http.dispose();
    this.d.restHttp?.dispose();
  }
}
