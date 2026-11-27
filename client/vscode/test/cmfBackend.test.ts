import * as assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { CmfStatement } from '../src/backends/cmf/api';
import { CmfRestSqlBackend } from '../src/backends/cmf/backend';
import type { SqlBackend } from '../src/core/backend';
import { InvalidConfigurationError } from '../src/core/errors';
import { config, fixture, startMockServer, testEnv, type MockServer, type RecordedRequest, type TestEnv } from './helpers';

const ENV = '/cmf/api/v1/environments/confluent-sql-shared';
const ST = `${ENV}/statements`;

/** In-memory CMF: statements created via POST answer with the fixture chosen by their SQL. */
class FakeCmf {
  readonly statements = new Map<string, CmfStatement>();
  /** SQL -> fixture name returned on GET of that statement. */
  readonly bySql = new Map<string, string>([
    ['SELECT id, name, price, ts FROM rec_src', 'statement-select-completed'],
    ['SHOW TABLES', 'statement-show-tables'],
    ['SHOW CATALOGS', 'statement-show-catalogs'],
    ['INSERT INTO rec_sink SELECT id FROM rec_gen', 'statement-insert-running'],
    ['SELECT id FROM rec_inf', 'statement-select-running'],
  ]);
  conflictsLeft = 0;
  deleted: string[] = [];
  puts: RecordedRequest[] = [];

  route = (req: RecordedRequest) => {
    const p = req.path;
    if (req.method === 'GET' && p === '/cmf/api/v1/system-information') {
      return { body: fixture('cmf/system-information.json') };
    }
    if (req.method === 'GET' && p === ENV) {
      return { body: fixture('cmf/environment.json') };
    }
    if (req.method === 'GET' && p === `${ENV}/compute-pools/shared`) {
      return { body: fixture('cmf/compute-pool-running.json') };
    }
    if (req.method === 'GET' && p === `${ENV}/catalog`) {
      return { body: fixture('cmf/environment-catalog.json') };
    }
    if (req.method === 'GET' && p === '/cmf/api/v1/catalogs/kafka') {
      return { body: fixture('cmf/kafka-catalogs.json') };
    }
    if (req.method === 'GET' && p === '/cmf/api/v1/catalogs/kafka/cloud/databases') {
      return { body: fixture('cmf/kafka-databases.json') };
    }
    if (req.method === 'POST' && p === ST) {
      if (this.conflictsLeft > 0) {
        this.conflictsLeft--;
        return { status: 409, body: fixture('cmf/error-409-exists.json') };
      }
      const body = req.body as CmfStatement;
      const tpl = this.bySql.get(body.spec.statement) ?? 'statement-ddl-completed';
      const stored = { ...fixture<CmfStatement>(`cmf/${tpl}.json`), metadata: { ...body.metadata }, spec: body.spec };
      this.statements.set(body.metadata.name, stored);
      return { body: { ...body, status: { phase: 'PENDING' } } };
    }
    if (req.method === 'GET' && p === ST) {
      return { body: fixture('cmf/statements-page.json') };
    }
    const m = /^\/cmf\/api\/v1\/environments\/confluent-sql-shared\/statements\/([^/]+)(\/results)?$/.exec(p);
    if (m) {
      const name = decodeURIComponent(m[1]);
      const s = this.statements.get(name);
      if (!s) {
        return { status: 404, body: fixture('cmf/error-404-statement.json') };
      }
      if (m[2]) {
        const token = req.query.get('page-token');
        if (!token) {
          return { body: fixture(s.status?.traits?.isBounded === false ? 'cmf/results-streaming-page1.json' : 'cmf/results-select.json') };
        }
        if (token === 'dG9rZW4tcGFnZS0y') {
          return { body: { ...fixture<object>('cmf/results-streaming-page2.json'), metadata: { annotations: { nextPageToken: '' } } } };
        }
        return { status: 400, body: fixture('cmf/error-400-invalid-token.json') };
      }
      if (req.method === 'GET') {
        return { body: s };
      }
      if (req.method === 'PUT') {
        this.puts.push(req);
        const md = (req.body as CmfStatement).metadata;
        if (md.updateTimestamp || md.creationTimestamp) {
          return { status: 422, body: fixture('cmf/error-422-update-timestamp.json') };
        }
        s.status = { ...s.status, phase: 'STOPPED' };
        return { status: 200 };
      }
      if (req.method === 'DELETE') {
        this.deleted.push(name);
        this.statements.delete(name);
        return { status: 204 };
      }
    }
    return undefined;
  };
}

describe('CmfRestSqlBackend against a mock CMF 2.5.1', () => {
  let server: MockServer;
  let cmf: FakeCmf;
  let env: TestEnv;
  let backend: SqlBackend;

  beforeEach(async () => {
    cmf = new FakeCmf();
    server = await startMockServer(cmf.route);
    const cfg = config({
      name: 'production-eu',
      backendType: 'cmf-rest-sql',
      baseUrl: `${server.url}/cmf/api/v1`, // prefix is tolerated
      authenticationType: 'bearerToken',
      cmf: {
        environment: 'confluent-sql-shared',
        computePool: 'shared',
        catalog: '_env_confluent-sql-shared',
        database: 'default',
        flinkConfiguration: { 'execution.runtime-mode': 'STREAMING' },
      },
    });
    env = await testEnv(cfg, { bearerToken: 'test-token-not-real' });
    backend = env.factory.create(cfg);
  });
  afterEach(async () => {
    backend.dispose();
    await server.close();
  });

  it('is created by the factory with the CMF capabilities', () => {
    assert.ok(backend instanceof CmfRestSqlBackend);
    const caps = backend.capabilities();
    assert.equal(caps.explain, false);
    assert.equal(caps.cancelOperation, true);
    assert.equal(caps.sessions, false);
    assert.equal(caps.jobManagement, true);
  });

  it('tests the connection via system-information, environment and compute pool', async () => {
    const s = await backend.testConnection();
    assert.equal(s.serverVersion, '2.5.1');
    assert.match(s.message, /CMF 2\.5\.1 · Environment confluent-sql-shared · Pool shared: RUNNING/);
    assert.deepEqual(
      server.requests.map((r) => r.path),
      ['/cmf/api/v1/system-information', ENV, `${ENV}/compute-pools/shared`],
    );
    assert.equal(server.requests[0].headers.authorization, 'Bearer test-token-not-real');
  });

  it('runs the end-to-end flow: session, submit, status, paged results, close', async () => {
    const session = await backend.openSession();
    assert.equal(session.serverSide, false);
    const op = await backend.executeStatement(session.id, 'SELECT id, name, price, ts FROM rec_src');
    const post = server.requests.find((r) => r.method === 'POST')!;
    const body = post.body as CmfStatement;
    assert.equal(body.apiVersion, 'cmf.confluent.io/v1');
    assert.equal(body.kind, 'Statement');
    assert.equal(body.spec.computePoolName, 'shared');
    assert.deepEqual(body.spec.properties, { 'sql.current-catalog': '_env_confluent-sql-shared', 'sql.current-database': 'default' });
    assert.deepEqual(body.spec.flinkConfiguration, { 'execution.runtime-mode': 'STREAMING' });
    assert.match(body.metadata.name, /^vscode-[a-z0-9]+-[0-9a-f]{6}$/);
    assert.equal(op.operationId, body.metadata.name);

    const status = await backend.getOperationStatus(session.id, op.operationId);
    assert.equal(status.state, 'finished');
    const page = await backend.fetchResults(session.id, op.operationId);
    assert.equal(page.rows.length, 5);
    assert.equal(page.columns.length, 4);
    assert.equal(page.nextPageToken, undefined);
    const resultsReq = server.requests.find((r) => r.path.endsWith('/results'))!;
    assert.equal(resultsReq.query.get('page-token'), null, 'first page without token');

    await backend.closeSession(session.id);
    assert.deepEqual(cmf.deleted, [op.operationId]);
  });

  it('pages streaming results with the CMF page token', async () => {
    const session = await backend.openSession();
    const op = await backend.executeStatement(session.id, 'SELECT id FROM rec_inf');
    const status = await backend.getOperationStatus(session.id, op.operationId);
    assert.equal(status.resultsAvailable, true);
    assert.equal(status.bounded, false);
    const p1 = await backend.fetchResults(session.id, op.operationId);
    assert.equal(p1.nextPageToken, 'dG9rZW4tcGFnZS0y');
    const p2 = await backend.fetchResults(session.id, op.operationId, p1.nextPageToken);
    assert.equal(p2.rows.length, 2);
    assert.equal(p2.nextPageToken, undefined);
    const tokens = server.requests.filter((r) => r.path.endsWith('/results')).map((r) => r.query.get('page-token'));
    assert.deepEqual(tokens, [null, 'dG9rZW4tcGFnZS0y']);
  });

  it('cancels via PUT spec.stopped=true without timestamps', async () => {
    const session = await backend.openSession();
    const op = await backend.executeStatement(session.id, 'SELECT id FROM rec_inf');
    await backend.cancelOperation(session.id, op.operationId);
    assert.equal(cmf.puts.length, 1);
    const put = cmf.puts[0].body as CmfStatement;
    assert.equal(put.spec.stopped, true);
    assert.deepEqual(Object.keys(put.metadata).sort(), ['labels', 'name']);
    assert.equal((await backend.getOperationStatus(session.id, op.operationId)).state, 'cancelled');
    // already terminal: no second PUT
    await backend.cancelOperation(session.id, op.operationId);
    assert.equal(cmf.puts.length, 1);
  });

  it('reports running INSERT jobs as detached and keeps them on session close', async () => {
    const session = await backend.openSession();
    const ins = await backend.executeStatement(session.id, 'INSERT INTO rec_sink SELECT id FROM rec_gen');
    const sel = await backend.executeStatement(session.id, 'SELECT id FROM rec_inf');
    const s = await backend.getOperationStatus(session.id, ins.operationId);
    assert.equal(s.detached, true);
    await backend.closeSession(session.id);
    assert.deepEqual(cmf.deleted, [sel.operationId]);
  });

  it('retries with a new name on 409 "already exists"', async () => {
    cmf.conflictsLeft = 1;
    const session = await backend.openSession();
    const op = await backend.executeStatement(session.id, 'SELECT 1');
    const names = server.requests.filter((r) => r.method === 'POST').map((r) => (r.body as CmfStatement).metadata.name);
    assert.equal(names.length, 2);
    assert.notEqual(names[0], names[1]);
    assert.equal(op.operationId, names[1]);
  });

  it('handles USE / SET / RESET client-side and applies them to later statements', async () => {
    const session = await backend.openSession();
    for (const sql of ['USE CATALOG `cloud`', 'USE kafka', "SET 'sql.local-time-zone' = 'UTC'", "SET 'parallelism.default' = '2'"]) {
      const op = await backend.executeStatement(session.id, sql);
      assert.equal((await backend.getOperationStatus(session.id, op.operationId)).state, 'finished');
    }
    const list = await backend.executeStatement(session.id, 'SET');
    const page = await backend.fetchResults(session.id, list.operationId);
    assert.deepEqual(page.rows.map((r) => r.values), [
      ['sql.local-time-zone', 'UTC'],
      ['execution.runtime-mode', 'STREAMING'],
      ['parallelism.default', '2'],
    ]);
    assert.equal(server.requests.length, 0, 'no HTTP for local statements');
    await backend.executeStatement(session.id, 'SELECT 1');
    const body = server.requests[0].body as CmfStatement;
    assert.equal(body.spec.properties?.['sql.current-catalog'], 'cloud');
    assert.equal(body.spec.properties?.['sql.current-database'], 'kafka');
    assert.equal(body.spec.properties?.['sql.local-time-zone'], 'UTC');
    assert.equal(body.spec.flinkConfiguration?.['parallelism.default'], '2');
    await backend.executeStatement(session.id, "RESET 'parallelism.default'");
    await backend.executeStatement(session.id, 'SELECT 2');
    assert.equal((server.requests[1].body as CmfStatement).spec.flinkConfiguration?.['parallelism.default'], undefined);
  });

  it('lists catalogs and databases via REST, tables via SHOW TABLES', async () => {
    const session = await backend.openSession();
    assert.deepEqual(await backend.listCatalogs(session.id), [{ name: '_env_confluent-sql-shared' }, { name: 'cloud' }]);
    assert.deepEqual(await backend.listDatabases(session.id, '_env_confluent-sql-shared'), [{ catalog: '_env_confluent-sql-shared', name: 'default' }]);
    assert.deepEqual(await backend.listDatabases(session.id, 'cloud'), [{ catalog: 'cloud', name: 'kafka' }]);
    const tables = await backend.listTables(session.id, 'cloud', 'kafka');
    const show = fixture<CmfStatement>('cmf/statement-show-tables.json');
    assert.deepEqual(tables.map((t) => t.name), show.result!.results.data!.map((r) => r.row[0]));
    const post = server.requests.find((r) => r.method === 'POST')!.body as CmfStatement;
    assert.deepEqual(post.spec.properties, { 'sql.current-catalog': 'cloud', 'sql.current-database': 'kafka' });
    // metadata statement is deleted afterwards
    assert.equal(cmf.deleted.length, 1);
    assert.equal(cmf.statements.size, 0);
  });

  it('lists statements (job management)', async () => {
    const list = await backend.listStatements!();
    assert.deepEqual(list.map((s) => s.state), ['finished', 'cancelled']);
    assert.equal(server.requests[0].query.get('size'), '100');
  });

  it('rejects a connection without environment', () => {
    assert.throws(
      () => new CmfRestSqlBackend({ config: { ...config({ name: 'x', backendType: 'flink-sql-gateway', baseUrl: 'http://h' }), backendType: 'cmf-rest-sql' }, http: undefined as never, logger: env.logger }),
      InvalidConfigurationError,
    );
  });
});
