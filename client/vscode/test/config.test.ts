import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateConnectionConfig, validateUrl } from '../src/core/config';
import { InvalidConfigurationError } from '../src/core/errors';

const cmf = { environment: 'env-a', computePool: 'pool-a' };

describe('URL validation', () => {
  it('accepts http(s) and strips trailing slashes', () => {
    const issues: string[] = [];
    assert.equal(validateUrl('https://example.invalid/api/', 'baseUrl', issues), 'https://example.invalid/api');
    assert.deepEqual(issues, []);
  });
  for (const [url, why] of [
    ['ftp://example.invalid', 'scheme'],
    ['not a url', 'syntax'],
    ['https://user:pw@example.invalid', 'credentials'],
    ['https://example.invalid?token=x', 'query'],
    ['', 'empty'],
  ]) {
    it(`rejects ${why}`, () => {
      const issues: string[] = [];
      validateUrl(url, 'baseUrl', issues);
      assert.equal(issues.length > 0, true);
    });
  }
  it('never echoes the password of a URL with credentials', () => {
    assert.throws(
      () => validateConnectionConfig({ name: 'x', backendType: 'flink-sql-gateway', baseUrl: 'https://u:s3cr3t-pw@example.invalid' }),
      (e: Error) => !e.message.includes('s3cr3t-pw'),
    );
  });
});

describe('connection validation', () => {
  it('normalises a valid CMF connection with defaults', () => {
    const { config, warnings } = validateConnectionConfig({
      name: 'production-eu',
      backendType: 'cmf-rest-sql',
      baseUrl: 'https://example.internal/api',
      authenticationType: 'bearerToken',
      requestTimeout: 30000,
      cmf,
    });
    assert.equal(config.backendType, 'cmf-rest-sql');
    assert.equal(config.cmf?.statementNamePrefix, 'vscode');
    assert.equal(config.cmf?.deleteStatementsOnClose, true);
    assert.deepEqual(warnings, []);
  });

  it('defaults authenticationType and requestTimeout', () => {
    const { config } = validateConnectionConfig({ name: 'local-flink', backendType: 'flink-sql-gateway', baseUrl: 'http://localhost:8083' });
    assert.equal(config.authenticationType, 'none');
    assert.equal(config.requestTimeout, 30000);
    assert.equal(config.gateway?.apiVersion, 'auto');
  });

  it('rejects secrets stored in settings', () => {
    assert.throws(
      () =>
        validateConnectionConfig({
          name: 'x',
          backendType: 'flink-sql-gateway',
          baseUrl: 'https://example.invalid',
          authenticationType: 'basic',
          username: 'u',
          password: 'do-not-store',
        }),
      (e: unknown) => e instanceof InvalidConfigurationError && /Secrets/.test(e.message) && !e.message.includes('do-not-store'),
    );
  });

  it('rejects a secret custom header that carries its value in settings', () => {
    assert.throws(() =>
      validateConnectionConfig({
        name: 'x',
        backendType: 'flink-sql-gateway',
        baseUrl: 'https://example.invalid',
        authenticationType: 'customHeaders',
        customHeaders: [{ name: 'X-API-Key', secret: true, value: 'abc' }],
      }),
    );
  });

  it('accepts non-secret custom headers with value', () => {
    const { config } = validateConnectionConfig({
      name: 'x',
      backendType: 'flink-sql-gateway',
      baseUrl: 'https://example.invalid',
      authenticationType: 'customHeaders',
      customHeaders: [{ name: 'X-Tenant', secret: false, value: 'blue' }, { name: 'X-API-Key' }],
    });
    assert.deepEqual(config.customHeaders, [
      { name: 'X-Tenant', secret: false, value: 'blue' },
      { name: 'X-API-Key', secret: true, value: undefined },
    ]);
  });

  it('requires CMF environment and compute pool', () => {
    assert.throws(
      () => validateConnectionConfig({ name: 'x', backendType: 'cmf-rest-sql', baseUrl: 'http://localhost:30080' }),
      /cmf\.environment.*cmf\.computePool|computePool/s,
    );
  });

  it('rejects unknown backend and auth types, bad names and timeouts', () => {
    assert.throws(() => validateConnectionConfig({ name: 'x', backendType: 'kafka', baseUrl: 'http://h' }), /backendType/);
    assert.throws(() => validateConnectionConfig({ name: 'x', backendType: 'flink-sql-gateway', baseUrl: 'http://h', authenticationType: 'oauth' }), /authenticationType/);
    assert.throws(() => validateConnectionConfig({ name: '../etc', backendType: 'flink-sql-gateway', baseUrl: 'http://h' }), /name/);
    assert.throws(() => validateConnectionConfig({ name: 'x', backendType: 'flink-sql-gateway', baseUrl: 'http://h', requestTimeout: 5 }), /requestTimeout/);
    assert.throws(() => validateConnectionConfig({ name: 'x', backendType: 'flink-sql-gateway', baseUrl: 'http://h', authenticationType: 'basic' }), /username/);
  });

  it('warns about credentials over plain http to remote hosts and disabled TLS checks', () => {
    const r1 = validateConnectionConfig({ name: 'x', backendType: 'flink-sql-gateway', baseUrl: 'http://remote.example.invalid', authenticationType: 'bearerToken' });
    assert.equal(r1.warnings.length, 1);
    const r2 = validateConnectionConfig({ name: 'x', backendType: 'flink-sql-gateway', baseUrl: 'http://localhost:8083', authenticationType: 'bearerToken' });
    assert.equal(r2.warnings.length, 0);
    const r3 = validateConnectionConfig({ name: 'x', backendType: 'flink-sql-gateway', baseUrl: 'https://h.invalid', tls: { rejectUnauthorized: false } });
    assert.match(r3.warnings[0], /TLS/);
  });

  it('validates gateway apiVersion and statement name prefix', () => {
    assert.throws(() => validateConnectionConfig({ name: 'x', backendType: 'flink-sql-gateway', baseUrl: 'http://h', gateway: { apiVersion: 'v9' } }), /apiVersion/);
    assert.throws(() => validateConnectionConfig({ name: 'x', backendType: 'cmf-rest-sql', baseUrl: 'http://h', cmf: { ...cmf, statementNamePrefix: 'Bad_Prefix' } }), /statementNamePrefix/);
  });
});
