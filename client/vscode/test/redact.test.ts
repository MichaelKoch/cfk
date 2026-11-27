import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AuthProvider, MemorySecretStore, secretKey, secretKinds } from '../src/core/auth';
import { AuthenticationError, StatementExecutionError, toFlinkSqlError } from '../src/core/errors';
import { HttpClient, NodeHttpTransport } from '../src/core/http';
import { REDACTED, Redactor } from '../src/core/redact';
import { config, startMockServer, testEnv } from './helpers';

describe('Redactor', () => {
  it('redacts registered secret values everywhere', () => {
    const r = new Redactor();
    r.addSecret('tok-123456');
    assert.equal(r.redact('error near tok-123456 here'), `error near ${REDACTED} here`);
  });

  it('redacts auth schemes, key=value pairs, JAAS and URL user info', () => {
    const r = new Redactor();
    assert.equal(r.redact('Authorization: Bearer abc.def.ghi'), `Authorization: Bearer ${REDACTED}`);
    assert.equal(r.redact('Basic dXNlcjpwYXNz'), `Basic ${REDACTED}`);
    assert.match(r.redact('password=hunter2&x=1'), new RegExp(`password=\\${REDACTED[0]}`));
    assert.ok(!r.redact('api_key: "k-777"').includes('k-777'));
    assert.ok(!r.redact('sasl.jaas.config=PlainLoginModule required username="u" password="p4ss";').includes('p4ss'));
    assert.ok(!r.redact('https://user:pw-9@example.invalid/x').includes('pw-9'));
  });

  it('redacts secret headers and secret-looking query parameters', () => {
    const r = new Redactor();
    r.addSecretHeader('X-API-Key');
    const h = r.redactHeaders({ Authorization: 'Bearer x', 'x-api-key': 'k', Accept: 'application/json' });
    assert.deepEqual(h, { Authorization: REDACTED, 'x-api-key': REDACTED, Accept: 'application/json' });
    assert.ok(!r.redactUrl('https://h.invalid/p?access_token=abc&page=1').includes('abc'));
  });
});

describe('secret usage', () => {
  it('reads secrets only from the SecretStore and builds auth headers', async () => {
    const cfg = config({ name: 'c', backendType: 'flink-sql-gateway', baseUrl: 'https://h.invalid', authenticationType: 'basic', username: 'alice' });
    const store = new MemorySecretStore();
    await store.store(secretKey('c', 'password'), 'pw-secret');
    const red = new Redactor();
    const h = await new AuthProvider(cfg, store, red).headers();
    assert.equal(h.Authorization, `Basic ${Buffer.from('alice:pw-secret').toString('base64')}`);
    assert.equal(red.redact(h.Authorization), `Basic ${REDACTED}`);
    assert.equal(red.redact('pw-secret'), REDACTED);
  });

  it('fails with AuthenticationError (without any secret) when the secret is missing', async () => {
    const cfg = config({ name: 'c', backendType: 'flink-sql-gateway', baseUrl: 'https://h.invalid', authenticationType: 'bearerToken' });
    await assert.rejects(new AuthProvider(cfg, new MemorySecretStore(), new Redactor()).headers(), AuthenticationError);
  });

  it('sends secret and non-secret custom headers', async () => {
    const cfg = config({
      name: 'c',
      backendType: 'flink-sql-gateway',
      baseUrl: 'https://h.invalid',
      authenticationType: 'customHeaders',
      customHeaders: [{ name: 'X-API-Key' }, { name: 'X-Tenant', secret: false, value: 'blue' }],
    });
    const store = new MemorySecretStore();
    await store.store(secretKey('c', 'header:x-api-key'), 'key-42');
    const red = new Redactor();
    const h = await new AuthProvider(cfg, store, red).headers();
    assert.deepEqual(h, { 'X-Tenant': 'blue', 'X-API-Key': 'key-42' });
    assert.ok(red.isSecretHeader('x-api-key'));
    assert.deepEqual(secretKinds(cfg), ['password', 'bearerToken', 'header:x-api-key']);
  });

  it('never logs or surfaces the token, even when the server echoes it', async () => {
    const token = 'tok-ECHOED-999';
    const server = await startMockServer((req) => ({
      status: 400,
      body: { errors: [{ message: `bad header ${String(req.headers.authorization)}` }] },
    }));
    try {
      const cfg = config({ name: 'c', backendType: 'cmf-rest-sql', baseUrl: server.url, authenticationType: 'bearerToken', cmf: { environment: 'e', computePool: 'p' } });
      const env = await testEnv(cfg, { bearerToken: token });
      const backend = env.factory.create(cfg);
      const err = await backend.testConnection().then(
        () => assert.fail('expected error'),
        (e: unknown) => toFlinkSqlError(e),
      );
      assert.ok(err instanceof StatementExecutionError);
      assert.ok(!err.message.includes(token), err.message);
      assert.ok(!(err.details ?? '').includes(token));
      assert.ok(!env.logger.text.includes(token), 'token leaked into log');
      assert.equal(server.requests[0].headers.authorization, `Bearer ${token}`);
      backend.dispose();
    } finally {
      await server.close();
    }
  });
});

describe('HTTP timeout', () => {
  it('raises TimeoutError when the server does not answer', async () => {
    const server = await startMockServer(() => ({ hang: true }));
    const red = new Redactor();
    const cfg = config({ name: 'c', backendType: 'flink-sql-gateway', baseUrl: server.url, requestTimeout: 1000 });
    const client = new HttpClient({
      baseUrl: server.url,
      timeoutMs: 150,
      auth: new AuthProvider(cfg, new MemorySecretStore(), red),
      redactor: red,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      transport: new NodeHttpTransport(),
    });
    try {
      await assert.rejects(client.request('GET', '/x'), (e: Error) => e.name === 'TimeoutError');
    } finally {
      client.dispose();
      await server.close();
    }
  });

  it('maps refused connections to ConnectionError', async () => {
    const red = new Redactor();
    const cfg = config({ name: 'c', backendType: 'flink-sql-gateway', baseUrl: 'http://127.0.0.1:1' });
    const client = new HttpClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 2000,
      auth: new AuthProvider(cfg, new MemorySecretStore(), red),
      redactor: red,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      transport: new NodeHttpTransport(),
    });
    await assert.rejects(client.request('GET', '/x'), (e: Error) => e.name === 'ConnectionError');
    client.dispose();
  });
});
