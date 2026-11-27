import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CmfRestSqlBackend } from '../src/backends/cmf/backend';
import { FlinkSqlGatewayBackend } from '../src/backends/flinkSqlGateway/backend';
import type { SqlBackend } from '../src/core/backend';
import { InvalidConfigurationError, SessionNotFoundError } from '../src/core/errors';
import { SessionManager } from '../src/core/sessionManager';
import type { SqlSession } from '../src/core/types';
import { CapturingLogger, config, testEnv } from './helpers';

const gw = config({ name: 'local-flink', backendType: 'flink-sql-gateway', baseUrl: 'http://localhost:8083' });
const cmf = config({ name: 'production-eu', backendType: 'cmf-rest-sql', baseUrl: 'https://example.internal/api', cmf: { environment: 'e', computePool: 'p' } });

describe('SqlBackendFactory', () => {
  it('creates the adapter matching backendType', async () => {
    const env = await testEnv(gw);
    const a = env.factory.create(gw);
    const b = env.factory.create(cmf);
    assert.ok(a instanceof FlinkSqlGatewayBackend);
    assert.ok(b instanceof CmfRestSqlBackend);
    assert.equal(a.connectionName, 'local-flink');
    assert.equal(b.type, 'cmf-rest-sql');
    a.dispose();
    b.dispose();
  });
  it('rejects unknown backend types', async () => {
    const env = await testEnv(gw);
    assert.throws(() => env.factory.create({ ...gw, backendType: 'other' as never }), InvalidConfigurationError);
  });
});

function fakeBackend(log: string[]) {
  let n = 0;
  let failNext = false;
  const b = {
    type: 'flink-sql-gateway',
    connectionName: 'x',
    capabilities: () => ({}),
    openSession: async (): Promise<SqlSession> => {
      log.push('open');
      return { id: `s${++n}`, serverSide: true, createdAt: 0, properties: {} };
    },
    closeSession: async (id: string) => {
      log.push(`close ${id}`);
    },
    heartbeat: async (id: string) => {
      log.push(`hb ${id}`);
    },
    executeStatement: async (sid: string) => {
      if (failNext) {
        failNext = false;
        throw new SessionNotFoundError('gone');
      }
      log.push(`exec ${sid}`);
      return { sessionId: sid, operationId: 'o', statement: '', submittedAt: 0 };
    },
    dispose: () => log.push('dispose'),
    failOnce: () => (failNext = true),
  };
  return b;
}

describe('SessionManager', () => {
  it('opens sessions lazily, once per purpose, shared by concurrent callers', async () => {
    const log: string[] = [];
    const sm = new SessionManager({ create: () => fakeBackend(log) as unknown as SqlBackend }, new CapturingLogger());
    const [a, b] = await Promise.all([sm.session(gw), sm.session(gw)]);
    assert.equal(a.id, b.id);
    const meta = await sm.session(gw, 'metadata');
    assert.notEqual(meta.id, a.id);
    assert.deepEqual(log, ['open', 'open']);
  });

  it('reopens a lost session once', async () => {
    const log: string[] = [];
    const fb = fakeBackend(log);
    const sm = new SessionManager({ create: () => fb as unknown as SqlBackend }, new CapturingLogger());
    await sm.session(gw);
    fb.failOnce();
    await sm.withSession(gw, 'query', (b, sid) => b.executeStatement(sid, 'SELECT 1'));
    assert.deepEqual(log, ['open', 'open', 'exec s2']);
  });

  it('closes all sessions on dispose and refuses new ones (no restore after restart)', async () => {
    const log: string[] = [];
    const sm = new SessionManager({ create: () => fakeBackend(log) as unknown as SqlBackend }, new CapturingLogger());
    await sm.session(gw);
    await sm.session(gw, 'metadata');
    await sm.closeAll(1000);
    assert.deepEqual(log.slice(2).sort(), ['close s1', 'close s2', 'dispose']);
    await assert.rejects(sm.session(gw));
  });

  it('recreates the backend and closes old sessions when the config changes', async () => {
    const log: string[] = [];
    const sm = new SessionManager({ create: () => fakeBackend(log) as unknown as SqlBackend }, new CapturingLogger());
    await sm.session(gw);
    await sm.session({ ...gw, requestTimeout: 5000 });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(log, ['open', 'open', 'close s1', 'dispose']);
  });

  it('sends heartbeats for server-side sessions and stops them on close', async () => {
    const log: string[] = [];
    const timers: (() => void)[] = [];
    let cleared = 0;
    const sm = new SessionManager({ create: () => fakeBackend(log) as unknown as SqlBackend }, new CapturingLogger(), {
      heartbeatMs: () => 1000,
      setInterval: ((fn: () => void) => {
        timers.push(fn);
        return timers.length as unknown as ReturnType<typeof setInterval>;
      }) as unknown as typeof setInterval,
      clearInterval: (() => cleared++) as unknown as typeof clearInterval,
    });
    await sm.session(gw);
    timers[0]();
    await new Promise((r) => setImmediate(r));
    assert.ok(log.includes('hb s1'));
    await sm.closeConnection('local-flink');
    assert.equal(cleared, 1);
  });
});
