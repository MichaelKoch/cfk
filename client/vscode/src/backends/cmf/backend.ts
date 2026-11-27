import { randomBytes, randomUUID } from 'node:crypto';
import type { SqlBackend } from '../../core/backend';
import { collectStatement, firstColumn, parseDescribe } from '../../core/collect';
import type { CmfOptions, ConnectionConfig } from '../../core/config';
import { FlinkSqlError, InvalidConfigurationError, StatementExecutionError } from '../../core/errors';
import { makeDataType } from '../../core/flinkTypes';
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
  ResultColumn,
  SessionOptions,
  SqlOperation,
  SqlSession,
  StatementSummary,
  Table,
  TableIdentifier,
  TableSchema,
} from '../../core/types';
import {
  CMF_API_PREFIX,
  CMF_API_VERSION,
  type CmfComputePool,
  type CmfEnvironmentCatalog,
  type CmfKafkaCatalogsPage,
  type CmfKafkaDatabasesPage,
  type CmfStatement,
  type CmfStatementResult,
  type CmfStatementsPage,
  type CmfSystemInformation,
} from './api';
import { isInteractive, isNameConflict, mapCmfResultPage, mapCmfSchema, mapCmfStatementSummary, mapCmfStatus } from './mapping';

export interface CmfDeps {
  config: ConnectionConfig;
  http: HttpClient;
  logger: Logger;
  clock?: Clock;
}

/** Client-side emulation of a SQL session: CMF statements are independent resources. */
interface CmfSessionContext {
  id: string;
  catalog?: string;
  database?: string;
  /** spec.properties (keys starting with "sql."). */
  properties: Record<string, string>;
  /** spec.flinkConfiguration. */
  flinkConfiguration: Record<string, string>;
  /** Statement names created in this session (for cleanup on close). */
  statements: Set<string>;
}

interface OperationCache {
  columns: ResultColumn[];
  sqlKind?: string;
  inline?: CmfStatementResult | null;
  fetchedInline?: boolean;
}

/** Catalog/database for an internal statement; unset fields fall back to the session (catalog only). */
interface Scope {
  catalog?: string;
  database?: string;
}

/** Locally answered statement (USE / SET / RESET). */
interface LocalOperation {
  page: QueryResultPage;
}

const enc = encodeURIComponent;
const IDENT = '(`(?:[^`]|``)+`|[A-Za-z_$][\\w$-]*)';
const RE_USE_CATALOG = new RegExp(`^USE\\s+CATALOG\\s+${IDENT}\\s*;?\\s*$`, 'i');
const RE_USE = new RegExp(`^USE\\s+${IDENT}(?:\\.${IDENT})?\\s*;?\\s*$`, 'i');
const RE_SET = /^SET\s+'([^']+)'\s*=\s*'((?:[^']|'')*)'\s*;?\s*$/i;
const RE_SET_LIST = /^SET\s*;?\s*$/i;
const RE_RESET = /^RESET(?:\s+'([^']+)')?\s*;?\s*$/i;

function unquote(id: string): string {
  return id.startsWith('`') ? id.slice(1, -1).replace(/``/g, '`') : id;
}

const STRING_TYPE = makeDataType({ root: 'VARCHAR', nullable: true, length: 2147483647 });

/** CMF 2.5.1 REST SQL adapter (Statements API of one Environment and Compute Pool). */
export class CmfRestSqlBackend implements SqlBackend {
  readonly type = 'cmf-rest-sql' as const;
  private readonly sessions = new Map<string, CmfSessionContext>();
  private readonly ops = new Map<string, OperationCache>();
  private readonly local = new Map<string, LocalOperation>();
  private readonly opts: CmfOptions;

  constructor(private readonly d: CmfDeps) {
    if (!d.config.cmf?.environment || !d.config.cmf.computePool) {
      throw new InvalidConfigurationError('CMF-Verbindungen brauchen cmf.environment und cmf.computePool.');
    }
    this.opts = d.config.cmf;
  }

  get connectionName(): string {
    return this.d.config.name;
  }

  capabilities(): BackendCapabilities {
    return {
      sessions: false, // emulated client-side
      cancelOperation: true, // PUT spec.stopped = true
      pagination: true, // page-token / nextPageToken
      catalogs: true,
      tableSchemas: true,
      explain: false, // CMF 2.5.1 answers EXPLAIN with FAILED "Statement type not supported yet."
      jobManagement: true, // GET /environments/{env}/statements
      streamingResults: true,
    };
  }

  private get envPath(): string {
    return `${CMF_API_PREFIX}/environments/${enc(this.opts.environment)}`;
  }

  private stmtPath(name?: string): string {
    return `${this.envPath}/statements${name ? `/${enc(name)}` : ''}`;
  }

  async testConnection(signal?: AbortSignal): Promise<ConnectionStatus> {
    const t0 = Date.now();
    const info = await this.d.http.request<CmfSystemInformation>('GET', `${CMF_API_PREFIX}/system-information`, {
      signal,
      allowStatus: [404],
    });
    const version = info.status === 200 ? info.body?.status?.version : undefined;
    await this.d.http.request('GET', this.envPath, { signal });
    const pool = await this.d.http.request<CmfComputePool>('GET', `${this.envPath}/compute-pools/${enc(this.opts.computePool)}`, {
      signal,
      allowStatus: [404],
    });
    if (pool.status === 404) {
      throw new InvalidConfigurationError(
        `Compute Pool „${this.opts.computePool}“ existiert nicht im Environment „${this.opts.environment}“.`,
      );
    }
    const phase = pool.body?.status?.phase ?? '?';
    const parts = [`CMF ${version ?? '(Version unbekannt)'}`, `Environment ${this.opts.environment}`, `Pool ${this.opts.computePool}: ${phase}`];
    if (version && !/^2\.5\./.test(version)) {
      parts.push('getestet mit CMF 2.5.1');
    }
    return {
      ok: true,
      message: parts.join(' · '),
      serverVersion: version,
      apiVersion: 'v1',
      capabilities: this.capabilities(),
      latencyMs: Date.now() - t0,
    };
  }

  async openSession(options: SessionOptions = {}): Promise<SqlSession> {
    const props: Record<string, string> = {};
    const flinkConfiguration: Record<string, string> = { ...(this.opts.flinkConfiguration ?? {}) };
    for (const [k, v] of Object.entries({ ...(this.opts.properties ?? {}), ...(options.properties ?? {}) })) {
      (k.startsWith('sql.') ? props : flinkConfiguration)[k] = v;
    }
    const ctx: CmfSessionContext = {
      id: randomUUID(),
      catalog: options.defaultCatalog ?? this.opts.catalog,
      database: options.defaultDatabase ?? this.opts.database,
      properties: props,
      flinkConfiguration,
      statements: new Set(),
    };
    this.sessions.set(ctx.id, ctx);
    return { id: ctx.id, serverSide: false, createdAt: Date.now(), properties: { ...props, ...flinkConfiguration } };
  }

  private ctx(sessionId: string): CmfSessionContext {
    const c = this.sessions.get(sessionId);
    if (!c) {
      throw new StatementExecutionError('Unbekannte Session. Bitte Statement erneut ausführen.');
    }
    return c;
  }

  /**
   * Deletes the session's statements: interactive ones (SELECT) and finished ones. Running
   * non-SELECT statements (e.g. INSERT jobs) are kept, they are the user's long-running jobs.
   */
  async closeSession(sessionId: string): Promise<void> {
    const c = this.sessions.get(sessionId);
    if (!c) {
      return;
    }
    this.sessions.delete(sessionId);
    if (this.opts.deleteStatementsOnClose === false) {
      return;
    }
    await Promise.all(
      [...c.statements].map(async (name) => {
        try {
          const st = await this.getStatement(name);
          if (!st) {
            return;
          }
          const status = mapCmfStatus(st);
          if (status.detached) {
            this.d.logger.info(`Statement ${name} läuft als Job weiter und wird nicht gelöscht.`);
            return;
          }
          await this.deleteStatement(name);
        } catch (e) {
          this.d.logger.warn(`Statement ${name} konnte nicht gelöscht werden: ${String(e)}`);
        } finally {
          this.ops.delete(name);
        }
      }),
    );
  }

  private newStatementName(): string {
    const prefix = this.opts.statementNamePrefix ?? 'vscode';
    const ts = Date.now().toString(36);
    return `${prefix}-${ts}-${randomBytes(3).toString('hex')}`;
  }

  private localOp(sessionId: string, statement: string, rows: unknown[][], columns: string[]): SqlOperation {
    const id = `local-${randomUUID()}`;
    this.local.set(id, {
      page: {
        columns: columns.map((name) => ({ name, type: STRING_TYPE })),
        rows: rows.map((values) => ({ kind: '+I', values })),
        notReady: false,
        hasRows: rows.length > 0,
      },
    });
    return { sessionId, operationId: id, statement, submittedAt: Date.now() };
  }

  /** USE / SET / RESET change the client-side session context, as CMF has no server sessions. */
  private tryLocal(c: CmfSessionContext, sql: string): SqlOperation | undefined {
    const s = sql.trim();
    let m = RE_USE_CATALOG.exec(s);
    if (m) {
      c.catalog = unquote(m[1]);
      c.database = undefined;
      return this.localOp(c.id, s, [['OK']], ['result']);
    }
    m = RE_USE.exec(s);
    if (m && !/^catalog$/i.test(m[1])) {
      if (m[2]) {
        c.catalog = unquote(m[1]);
        c.database = unquote(m[2]);
      } else {
        c.database = unquote(m[1]);
      }
      return this.localOp(c.id, s, [['OK']], ['result']);
    }
    m = RE_SET.exec(s);
    if (m) {
      const [k, v] = [m[1], m[2].replace(/''/g, "'")];
      (k.startsWith('sql.') ? c.properties : c.flinkConfiguration)[k] = v;
      return this.localOp(c.id, s, [['OK']], ['result']);
    }
    if (RE_SET_LIST.test(s)) {
      const all = { ...c.properties, ...c.flinkConfiguration };
      return this.localOp(c.id, s, Object.entries(all).map(([k, v]) => [k, v]), ['key', 'value']);
    }
    m = RE_RESET.exec(s);
    if (m) {
      if (m[1]) {
        delete c.properties[m[1]];
        delete c.flinkConfiguration[m[1]];
      } else {
        c.properties = {};
        c.flinkConfiguration = { ...(this.opts.flinkConfiguration ?? {}) };
      }
      return this.localOp(c.id, s, [['OK']], ['result']);
    }
    return undefined;
  }

  private buildStatement(c: CmfSessionContext, name: string, sql: string, options: ExecutionOptions, scope?: Scope): CmfStatement {
    const properties: Record<string, string> = { ...c.properties };
    const cat = scope?.catalog ?? c.catalog;
    const db = scope ? scope.database : c.database;
    if (cat) {
      properties['sql.current-catalog'] = cat;
    }
    if (db) {
      properties['sql.current-database'] = db;
    }
    return {
      apiVersion: CMF_API_VERSION,
      kind: 'Statement',
      metadata: { name, labels: { 'created-by': 'flink-sql-vscode' } },
      spec: {
        statement: sql,
        computePoolName: this.opts.computePool,
        properties,
        flinkConfiguration: { ...c.flinkConfiguration, ...(options.executionConfig ?? {}) },
      },
    };
  }

  async executeStatement(sessionId: string, statement: string, options: ExecutionOptions = {}): Promise<SqlOperation> {
    return this.submit(sessionId, statement, options);
  }

  /** `scope` (internal metadata statements) overrides catalog/database and skips local handling. */
  private async submit(sessionId: string, statement: string, options: ExecutionOptions, scope?: Scope): Promise<SqlOperation> {
    const c = this.ctx(sessionId);
    const local = scope ? undefined : this.tryLocal(c, statement);
    if (local) {
      return local;
    }
    for (let attempt = 0; ; attempt++) {
      const name = this.newStatementName();
      try {
        await this.d.http.request<CmfStatement>('POST', this.stmtPath(), {
          body: this.buildStatement(c, name, statement, options, scope),
          signal: options.signal,
        });
        c.statements.add(name);
        return { sessionId, operationId: name, statement, submittedAt: Date.now() };
      } catch (e) {
        if (attempt < 2 && e instanceof FlinkSqlError && isNameConflict(e)) {
          continue;
        }
        throw e;
      }
    }
  }

  private async getStatement(name: string, signal?: AbortSignal): Promise<CmfStatement | undefined> {
    const res = await this.d.http.request<CmfStatement>('GET', this.stmtPath(name), { signal, allowStatus: [404] });
    return res.status === 404 ? undefined : res.body;
  }

  private async deleteStatement(name: string): Promise<void> {
    await this.d.http.request('DELETE', this.stmtPath(name), { allowStatus: [404] });
  }

  private remember(name: string, st: CmfStatement): OperationCache {
    const prev = this.ops.get(name);
    const columns = mapCmfSchema(st.status?.traits?.schema);
    const cache: OperationCache = {
      columns: columns.length ? columns : (prev?.columns ?? []),
      sqlKind: st.status?.traits?.sqlKind ?? prev?.sqlKind,
      inline: st.result ?? prev?.inline,
      fetchedInline: prev?.fetchedInline,
    };
    this.ops.set(name, cache);
    return cache;
  }

  async getOperationStatus(_sessionId: string, operationId: string, signal?: AbortSignal): Promise<OperationStatus> {
    if (this.local.has(operationId)) {
      return { state: 'finished', resultsAvailable: true, bounded: true, nativeState: 'LOCAL' };
    }
    const st = await this.getStatement(operationId, signal);
    if (!st) {
      return { state: 'closed', resultsAvailable: false, nativeState: 'NOT_FOUND', detail: 'Statement existiert nicht mehr.' };
    }
    this.remember(operationId, st);
    return mapCmfStatus(st);
  }

  async fetchResults(_sessionId: string, operationId: string, pageToken?: string, signal?: AbortSignal): Promise<QueryResultPage> {
    const local = this.local.get(operationId);
    if (local) {
      return local.page;
    }
    let cache = this.ops.get(operationId);
    if (!cache || (!cache.columns.length && !cache.inline)) {
      const st = await this.getStatement(operationId, signal);
      if (!st) {
        throw new StatementExecutionError('Das Statement existiert nicht mehr.');
      }
      cache = this.remember(operationId, st);
    }
    if (!isInteractive(cache.sqlKind)) {
      // SHOW / DESCRIBE …: rows are inline in the statement; DDL has none.
      if (!cache.inline) {
        return { columns: [], rows: [], notReady: false, hasRows: false };
      }
      return mapCmfResultPage(cache.columns, cache.inline, false);
    }
    const res = await this.d.http.request<CmfStatementResult>('GET', `${this.stmtPath(operationId)}/results`, {
      signal,
      query: pageToken ? { 'page-token': pageToken } : undefined,
    });
    return mapCmfResultPage(cache.columns, res.body, true);
  }

  /** CMF stops a statement by updating spec.stopped (metadata must not carry timestamps). */
  async cancelOperation(_sessionId: string, operationId: string): Promise<void> {
    if (this.local.has(operationId)) {
      return;
    }
    const st = await this.getStatement(operationId);
    if (!st) {
      return;
    }
    const state = mapCmfStatus(st).state;
    if (state === 'finished' || state === 'failed' || state === 'cancelled' || state === 'closed') {
      return;
    }
    const body = {
      apiVersion: st.apiVersion ?? CMF_API_VERSION,
      kind: st.kind ?? 'Statement',
      metadata: { name: st.metadata.name, labels: st.metadata.labels, annotations: st.metadata.annotations },
      spec: { ...st.spec, stopped: true },
    };
    await this.d.http.request('PUT', this.stmtPath(operationId), { body });
  }

  /** Deletes the statement (used for internal metadata statements). */
  async closeOperation(sessionId: string, operationId: string): Promise<void> {
    if (this.local.delete(operationId)) {
      return;
    }
    await this.deleteStatement(operationId);
    this.ops.delete(operationId);
    this.sessions.get(sessionId)?.statements.delete(operationId);
  }

  private collectIn(sessionId: string, sql: string, scope: Scope, signal?: AbortSignal) {
    const timeoutMs = Math.max(this.d.config.requestTimeout * 2, 60000);
    // Same backend, but statements run with the given catalog/database instead of the session's.
    const scoped: Pick<SqlBackend, 'executeStatement' | 'getOperationStatus' | 'fetchResults' | 'closeOperation'> = {
      executeStatement: (sid, stmt, o) => this.submit(sid, stmt, o ?? {}, scope),
      getOperationStatus: (sid, op, s) => this.getOperationStatus(sid, op, s),
      fetchResults: (sid, op, t, s) => this.fetchResults(sid, op, t, s),
      closeOperation: (sid, op) => this.closeOperation(sid, op),
    };
    return collectStatement(scoped, sessionId, sql, { timeoutMs, signal, clock: this.d.clock });
  }

  async listCatalogs(sessionId: string, signal?: AbortSignal): Promise<Catalog[]> {
    const names: string[] = [];
    let restOk = false;
    const env = await this.envCatalog(signal);
    if (env) {
      names.push(env.name);
      restOk = true;
    }
    try {
      const res = await this.d.http.request<CmfKafkaCatalogsPage>('GET', `${CMF_API_PREFIX}/catalogs/kafka`, { signal, query: { size: 200 } });
      restOk = true;
      for (const cat of res.body?.items ?? []) {
        const access = cat.status?.environmentsWithAccess;
        if (!access || access.includes(this.opts.environment)) {
          names.push(cat.metadata.name);
        }
      }
    } catch (e) {
      this.d.logger.warn(`Kafka-Catalogs über REST nicht lesbar, nutze SHOW CATALOGS: ${String(e)}`);
    }
    if (!restOk || !names.length) {
      return firstColumn(await this.collectIn(sessionId, 'SHOW CATALOGS', {}, signal)).map((name) => ({ name }));
    }
    return names.map((name) => ({ name }));
  }

  private async envCatalog(signal?: AbortSignal): Promise<CmfEnvironmentCatalog | undefined> {
    const res = await this.d.http.request<CmfEnvironmentCatalog>('GET', `${this.envPath}/catalog`, { signal, allowStatus: [404] });
    return res.status === 404 ? undefined : res.body;
  }

  async listDatabases(sessionId: string, catalog: string, signal?: AbortSignal): Promise<Database[]> {
    const env = await this.envCatalog(signal);
    if (env && env.name === catalog) {
      return env.databases.map((d) => ({ catalog, name: d.name }));
    }
    const res = await this.d.http.request<CmfKafkaDatabasesPage>('GET', `${CMF_API_PREFIX}/catalogs/kafka/${enc(catalog)}/databases`, {
      signal,
      allowStatus: [403, 404],
      query: { size: 200 },
    });
    if (res.status === 200) {
      return (res.body?.items ?? [])
        .filter((d) => !d.status?.environmentsWithAccess || d.status.environmentsWithAccess.includes(this.opts.environment))
        .map((d) => ({ catalog, name: d.metadata.name }));
    }
    const names = firstColumn(await this.collectIn(sessionId, 'SHOW DATABASES', { catalog }, signal));
    return names.map((name) => ({ catalog, name }));
  }

  async listTables(sessionId: string, catalog: string, database: string, signal?: AbortSignal): Promise<Table[]> {
    const names = firstColumn(await this.collectIn(sessionId, 'SHOW TABLES', { catalog, database }, signal));
    return names.map((name) => ({ catalog, database, name }));
  }

  async getTableSchema(sessionId: string, t: TableIdentifier, signal?: AbortSignal): Promise<TableSchema> {
    const r = await this.collectIn(
      sessionId,
      `DESCRIBE ${quoteIdent(t.catalog)}.${quoteIdent(t.database)}.${quoteIdent(t.table)}`,
      { catalog: t.catalog, database: t.database },
      signal,
    );
    return parseDescribe(t, r);
  }

  async listStatements(signal?: AbortSignal): Promise<StatementSummary[]> {
    const out: StatementSummary[] = [];
    const size = 100;
    for (let page = 0; page < 10; page++) {
      const res = await this.d.http.request<CmfStatementsPage>('GET', this.stmtPath(), { signal, query: { page, size } });
      const items = res.body?.items ?? [];
      out.push(...items.map(mapCmfStatementSummary));
      if (items.length < size) {
        break;
      }
    }
    return out;
  }

  dispose(): void {
    this.d.http.dispose();
  }
}
