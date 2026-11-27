import * as assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { GwFetchResultsResponse } from '../src/backends/flinkSqlGateway/api';
import { FlinkSqlGatewayBackend } from '../src/backends/flinkSqlGateway/backend';
import { extractGatewayError, mapGatewayHttpError, mapGatewayPage, mapGatewayStatus, tokenFromUri } from '../src/backends/flinkSqlGateway/mapping';
import { chooseVersion, featuresFor, parseFlinkVersion, sqlFeaturesFor } from '../src/backends/flinkSqlGateway/versions';
import type { SqlBackend } from '../src/core/backend';
import { ApiVersionError, SessionNotFoundError, StatementExecutionError } from '../src/core/errors';
import { config, fixture, startMockServer, testEnv, type MockServer, type RecordedRequest } from './helpers';

const S = '00000000-0000-4000-8000-0000000000a1';
const O = '00000000-0000-4000-8000-0000000000b2';

describe('SQL Gateway status mapping', () => {
  const expected: Record<string, [string, boolean]> = {
    INITIALIZED: ['pending', false],
    PENDING: ['pending', false],
    RUNNING: ['running', false],
    FINISHED: ['finished', true],
    CANCELED: ['cancelled', false],
    CLOSED: ['closed', false],
    ERROR: ['failed', false],
    TIMEOUT: ['timeout', false],
    WHATEVER: ['unknown', false],
  };
  for (const [native, [state, avail]] of Object.entries(expected)) {
    it(native, () => {
      const s = mapGatewayStatus(native);
      assert.equal(s.state, state);
      assert.equal(s.resultsAvailable, avail);
      assert.equal(s.nativeState, native);
    });
  }
});

describe('SQL Gateway result mapping and pagination', () => {
  it('maps PAYLOAD with row kinds, types and next token', () => {
    const p = mapGatewayPage(fixture<GwFetchResultsResponse>('gateway/results-payload-v3.json'));
    assert.deepEqual(p.rows.map((r) => r.kind), ['+I', '-U', '+U', '-D']);
    assert.deepEqual(p.columns.map((c) => c.type.display), ['INT', 'BIGINT NOT NULL', 'DECIMAL(10, 2)']);
    assert.equal(p.nextPageToken, '1');
    assert.equal(p.notReady, false);
  });
  it('NOT_READY keeps the same token', () => {
    const p = mapGatewayPage(fixture<GwFetchResultsResponse>('gateway/results-not-ready.json'));
    assert.equal(p.notReady, true);
    assert.equal(p.nextPageToken, '0');
  });
  it('EOS ends the result', () => {
    assert.equal(mapGatewayPage(fixture<GwFetchResultsResponse>('gateway/results-eos-v3.json')).nextPageToken, undefined);
  });
  it('parses v1 and v2+ nextResultUri forms', () => {
    assert.equal(tokenFromUri(`/v1/sessions/${S}/operations/${O}/result/7`), '7');
    assert.equal(tokenFromUri(`/v3/sessions/${S}/operations/${O}/result/12?rowFormat=JSON`), '12');
    assert.equal(tokenFromUri(null), undefined);
    assert.throws(() => tokenFromUri('/weird'));
  });
  it('DDL results (resultKind SUCCESS) have no rows to show', () => {
    assert.equal(mapGatewayPage(fixture<GwFetchResultsResponse>('gateway/results-ddl-ok-v3.json')).hasRows, false);
  });
});

describe('SQL Gateway errors', () => {
  it('extracts the deepest cause as message', () => {
    const { message, details } = extractGatewayError(fixture<{ errors: string[] }>('gateway/error-operation-failed.json').errors);
    assert.equal(message, "SQL validation failed. From line 1, column 15 to line 1, column 28: Object 'does_not_exist' not found");
    assert.match(details, /FetchResultsHandler/);
  });
  it('detects lost sessions', () => {
    const body = fixture('gateway/error-session-not-found.json');
    assert.ok(mapGatewayHttpError(500, body, '', 'POST', `/v3/sessions/${S}/statements`) instanceof SessionNotFoundError);
  });
  it('maps statement errors', () => {
    const body = fixture('gateway/error-operation-failed.json');
    assert.ok(mapGatewayHttpError(500, body, '', 'GET', `/v3/sessions/${S}/operations/${O}/result/0`) instanceof StatementExecutionError);
  });
});

describe('SQL Gateway version mapping', () => {
  it('chooses the highest common version', () => {
    assert.equal(chooseVersion(['V1', 'V2', 'V3']), 'v3');
    assert.equal(chooseVersion(['V1', 'V2', 'V3', 'V4', 'V5']), 'v4');
    assert.equal(chooseVersion(['V1']), 'v1');
  });
  it('honours a configured version and rejects unsupported ones', () => {
    assert.equal(chooseVersion(['V1', 'V2'], 'v1'), 'v1');
    assert.throws(() => chooseVersion(['V1', 'V2'], 'v3'), ApiVersionError);
    assert.throws(() => chooseVersion(['V0']), ApiVersionError);
  });
  it('knows feature differences', () => {
    assert.equal(featuresFor('v1').rowFormatParam, false);
    assert.equal(featuresFor('v2').rowFormatParam, true);
    assert.equal(sqlFeaturesFor(parseFlinkVersion('1.18.1')).showDatabasesFrom, false);
    assert.equal(sqlFeaturesFor(parseFlinkVersion('1.19.0')).showDatabasesFrom, true);
    assert.equal(sqlFeaturesFor(parseFlinkVersion('2.1')).showDatabasesFrom, true);
    assert.equal(sqlFeaturesFor(undefined).showDatabasesFrom, false);
  });
});

/** Minimal SQL Gateway: answers SHOW statements with fixed rows; tracks statements per operation. */
function gateway(opts: { versions: string; info: string; failSql?: string; v1?: boolean }) {
  const ops: { id: string; sql: string; status: string }[] = [];
  const rowsFor = (sql: string): unknown[][] => {
    if (/^SHOW CATALOGS/i.test(sql)) return [['default_catalog'], ['hive']];
    if (/^SHOW CURRENT CATALOG/i.test(sql)) return [['default_catalog']];
    if (/^SHOW DATABASES/i.test(sql)) return [['default_database'], ['sales']];
    if (/^SHOW TABLES/i.test(sql)) return [['orders']];
    if (/^DESCRIBE/i.test(sql)) return [['id', 'BIGINT', false, 'PRI(id)', null, null], ['ts', 'TIMESTAMP(3)', true, null, null, '`ts` - INTERVAL \'5\' SECOND']];
    return [[1]];
  };
  const route = (req: RecordedRequest) => {
    const p = req.path;
    if (p === '/api_versions') return { body: fixture(`gateway/${opts.versions}.json`) };
    if (/^\/v\d\/info$/.test(p)) return { body: fixture(`gateway/${opts.info}.json`) };
    if (/^\/v\d\/sessions$/.test(p) && req.method === 'POST') return { body: fixture('gateway/open-session.json') };
    if (/^\/v\d\/sessions\/[^/]+$/.test(p) && req.method === 'DELETE') return { body: fixture('gateway/close-session.json') };
    if (/\/heartbeat$/.test(p)) return { body: {} };
    if (/\/statements$/.test(p) && req.method === 'POST') {
      const sql = (req.body as { statement: string }).statement;
      const id = `op-${ops.length}`;
      ops.push({ id, sql, status: sql === opts.failSql ? 'ERROR' : 'FINISHED' });
      return { body: { operationHandle: id } };
    }
    const m = /\/operations\/([^/]+)\/(status|cancel|close|result\/(\d+))$/.exec(p);
    if (m) {
      const op = ops.find((o) => o.id === m[1])!;
      if (m[2] === 'status') return { body: { status: op.status } };
      if (m[2] === 'cancel') {
        op.status = 'CANCELED';
        return { body: { status: 'CANCELED' } };
      }
      if (m[2] === 'close') return { body: { status: 'CLOSED' } };
      if (op.status === 'ERROR') return { status: 500, body: fixture('gateway/error-operation-failed.json') };
      const token = Number(m[3]);
      const prefix = opts.v1 ? 'v1' : 'v3';
      if (token === 0) {
        return {
          body: {
            resultType: 'PAYLOAD',
            resultKind: 'SUCCESS_WITH_CONTENT',
            results: {
              columns: [{ name: 'c', logicalType: { type: 'VARCHAR', nullable: true, length: 2147483647 } }],
              data: rowsFor(op.sql).map((fields) => ({ kind: 'INSERT', fields })),
            },
            nextResultUri: `/${prefix}/sessions/${S}/operations/${op.id}/result/1${opts.v1 ? '' : '?rowFormat=JSON'}`,
          },
        };
      }
      return { body: { resultType: 'EOS', results: { columns: [], data: [] } } };
    }
    return undefined;
  };
  return { ops, route };
}

describe('FlinkSqlGatewayBackend against a mock gateway', () => {
  let server: MockServer | undefined;
  let backend: SqlBackend | undefined;
  afterEach(async () => {
    backend?.dispose();
    await server?.close();
  });

  async function setup(g: ReturnType<typeof gateway>, extra: Record<string, unknown> = {}) {
    server = await startMockServer(g.route);
    const cfg = config({ name: 'local-flink', backendType: 'flink-sql-gateway', baseUrl: server.url, ...extra });
    const env = await testEnv(cfg);
    backend = env.factory.create(cfg);
    return { backend, server, env };
  }

  it('detects version and runs the full flow on API v3', async () => {
    const g = gateway({ versions: 'api-versions-1.20', info: 'info-1.20' });
    const { backend, server } = await setup(g);
    assert.ok(backend instanceof FlinkSqlGatewayBackend);
    const st = await backend.testConnection();
    assert.equal(st.apiVersion, 'v3');
    assert.match(st.message, /Apache Flink 1\.20\.1 · REST API v3/);
    const session = await backend.openSession({ properties: { 'table.local-time-zone': 'UTC' } });
    assert.equal(session.id, S);
    const op = await backend.executeStatement(session.id, 'SELECT 1', { executionConfig: { 'parallelism.default': '1' } });
    assert.equal((await backend.getOperationStatus(session.id, op.operationId)).state, 'finished');
    const p1 = await backend.fetchResults(session.id, op.operationId);
    assert.equal(p1.nextPageToken, '1');
    const p2 = await backend.fetchResults(session.id, op.operationId, p1.nextPageToken);
    assert.equal(p2.nextPageToken, undefined);
    await backend.cancelOperation(session.id, op.operationId);
    await backend.closeSession(session.id);

    const calls = server.requests.map((r) => `${r.method} ${r.path}${r.query.get('rowFormat') ? '?rowFormat=' + r.query.get('rowFormat') : ''}`);
    assert.deepEqual(calls, [
      'GET /api_versions',
      'GET /v3/info',
      'POST /v3/sessions',
      'POST /v3/sessions/' + S + '/statements',
      'GET /v3/sessions/' + S + '/operations/op-0/status',
      'GET /v3/sessions/' + S + '/operations/op-0/result/0?rowFormat=JSON',
      'GET /v3/sessions/' + S + '/operations/op-0/result/1?rowFormat=JSON',
      'POST /v3/sessions/' + S + '/operations/op-0/cancel',
      'DELETE /v3/sessions/' + S,
    ]);
    assert.deepEqual(server.requests[2].body, { properties: { 'table.local-time-zone': 'UTC' } });
    assert.deepEqual(server.requests[3].body, { statement: 'SELECT 1', executionConfig: { 'parallelism.default': '1' } });
  });

  it('uses API v1 without rowFormat when configured', async () => {
    const g = gateway({ versions: 'api-versions-1.18', info: 'info-1.18', v1: true });
    const { backend, server } = await setup(g, { gateway: { apiVersion: 'v1' } });
    const s = await backend.openSession();
    const op = await backend.executeStatement(s.id, 'SELECT 1');
    await backend.fetchResults(s.id, op.operationId);
    const fetch = server.requests.find((r) => r.path.includes('/result/'))!;
    assert.match(fetch.path, /^\/v1\//);
    assert.equal(fetch.query.get('rowFormat'), null);
  });

  it('fails with ApiVersionError when the configured version is not offered', async () => {
    const g = gateway({ versions: 'api-versions-1.18', info: 'info-1.18' });
    const { backend } = await setup(g, { gateway: { apiVersion: 'v4' } });
    await assert.rejects(backend.testConnection(), ApiVersionError);
  });

  it('reports the server error text for failed operations', async () => {
    const g = gateway({ versions: 'api-versions-1.20', info: 'info-1.20', failSql: 'SELECT * FROM does_not_exist' });
    const { backend } = await setup(g);
    const s = await backend.openSession();
    const op = await backend.executeStatement(s.id, 'SELECT * FROM does_not_exist');
    const st = await backend.getOperationStatus(s.id, op.operationId);
    assert.equal(st.state, 'failed');
    assert.match(st.detail ?? '', /Object 'does_not_exist' not found/);
  });

  it('lists databases with SHOW DATABASES FROM on Flink 1.20', async () => {
    const g = gateway({ versions: 'api-versions-1.20', info: 'info-1.20' });
    const { backend } = await setup(g);
    const s = await backend.openSession();
    assert.deepEqual(await backend.listCatalogs(s.id), [{ name: 'default_catalog' }, { name: 'hive' }]);
    assert.deepEqual((await backend.listDatabases(s.id, 'hive')).map((d) => d.name), ['default_database', 'sales']);
    assert.deepEqual(await backend.listTables(s.id, 'hive', 'sales'), [{ catalog: 'hive', database: 'sales', name: 'orders' }]);
    const schema = await backend.getTableSchema!(s.id, { catalog: 'hive', database: 'sales', table: 'orders' });
    assert.deepEqual(schema.columns[0], { name: 'id', type: 'BIGINT', nullable: false, key: 'PRI(id)', extras: undefined, watermark: undefined });
    assert.equal(schema.columns[1].watermark, "`ts` - INTERVAL '5' SECOND");
    assert.deepEqual(
      g.ops.map((o) => o.sql),
      ['SHOW CATALOGS', 'SHOW DATABASES FROM `hive`', 'SHOW TABLES FROM `hive`.`sales`', 'DESCRIBE `hive`.`sales`.`orders`'],
    );
  });

  it('falls back to USE CATALOG on Flink 1.18 and restores the catalog', async () => {
    const g = gateway({ versions: 'api-versions-1.18', info: 'info-1.18' });
    const { backend } = await setup(g);
    const s = await backend.openSession();
    await backend.listDatabases(s.id, 'hive');
    assert.deepEqual(
      g.ops.map((o) => o.sql),
      ['SHOW CURRENT CATALOG', 'USE CATALOG `hive`', 'SHOW DATABASES', 'USE CATALOG `default_catalog`'],
    );
  });

  it('job management needs restApiUrl', async () => {
    const g = gateway({ versions: 'api-versions-1.20', info: 'info-1.20' });
    const { backend } = await setup(g);
    assert.equal(backend.capabilities().jobManagement, false);
    await assert.rejects(backend.listStatements!(), /nicht auflisten/);
  });

  it('lists Flink jobs via the Flink REST API', async () => {
    const rest = await startMockServer((r) => (r.path === '/jobs/overview' ? { body: fixture('gateway/jobs-overview.json') } : undefined));
    try {
      const g = gateway({ versions: 'api-versions-1.20', info: 'info-1.20' });
      const { backend } = await setup(g, { restApiUrl: rest.url });
      assert.equal(backend.capabilities().jobManagement, true);
      const jobs = await backend.listStatements!();
      assert.deepEqual(jobs.map((j) => j.state), ['running', 'finished']);
    } finally {
      await rest.close();
    }
  });
});
