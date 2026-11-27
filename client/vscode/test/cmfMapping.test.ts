import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CmfStatement, CmfStatementResult } from '../src/backends/cmf/api';
import {
  cmfNextToken,
  isNameConflict,
  mapCmfDataType,
  mapCmfHttpError,
  mapCmfResultPage,
  mapCmfRows,
  mapCmfSchema,
  mapCmfStatus,
} from '../src/backends/cmf/mapping';
import {
  AuthenticationError,
  AuthorizationError,
  BackendError,
  InvalidConfigurationError,
  StatementExecutionError,
} from '../src/core/errors';
import { fixture } from './helpers';

const st = (name: string) => fixture<CmfStatement>(`cmf/${name}.json`);
const res = (name: string) => fixture<CmfStatementResult>(`cmf/${name}.json`);

describe('CMF status mapping (recorded CMF 2.5.1 responses)', () => {
  const cases: [string, Partial<ReturnType<typeof mapCmfStatus>>][] = [
    ['statement-select-pending', { state: 'pending', resultsAvailable: false, bounded: false, detached: false, nativeState: 'PENDING' }],
    ['statement-select-running', { state: 'running', resultsAvailable: true, bounded: false, detached: false }],
    ['statement-select-completed', { state: 'finished', resultsAvailable: true, bounded: true }],
    ['statement-show-catalogs', { state: 'finished', resultsAvailable: true }],
    ['statement-ddl-completed', { state: 'finished', resultsAvailable: true }],
    ['statement-insert-running', { state: 'running', resultsAvailable: false, detached: true, bounded: false }],
    ['statement-stopped', { state: 'cancelled', resultsAvailable: false }],
    ['statement-explain-failed', { state: 'failed', detail: 'Statement type not supported yet.' }],
  ];
  for (const [name, expected] of cases) {
    it(name, () => {
      const s = mapCmfStatus(st(name));
      for (const [k, v] of Object.entries(expected)) {
        assert.deepEqual(s[k as keyof typeof s], v, `${name}.${k}`);
      }
    });
  }

  it('keeps the compiler error as detail', () => {
    assert.match(mapCmfStatus(st('statement-validation-failed')).detail ?? '', /Object 'does_not_exist' not found/);
  });

  it('maps every documented phase', () => {
    const phases: Record<string, string> = {
      PENDING: 'pending',
      RUNNING: 'running',
      COMPLETED: 'finished',
      DELETING: 'closed',
      FAILING: 'failed',
      FAILED: 'failed',
      STOPPED: 'cancelled',
      SOMETHING_NEW: 'unknown',
    };
    for (const [phase, state] of Object.entries(phases)) {
      const s = st('statement-select-completed');
      s.status!.phase = phase;
      assert.equal(mapCmfStatus(s).state, state, phase);
    }
  });
});

describe('CMF schema and data type mapping', () => {
  it('maps the result schema to common columns', () => {
    const cols = mapCmfSchema(st('statement-select-completed').status?.traits?.schema);
    assert.deepEqual(
      cols.map((c) => [c.name, c.type.display]),
      [
        ['id', 'INT'],
        ['name', 'STRING'],
        ['price', 'DECIMAL(10, 2)'],
        ['ts', 'TIMESTAMP(3)'],
      ],
    );
  });
  it('renders NOT NULL and nested types', () => {
    const cols = mapCmfSchema(st('statement-changelog-completed').status?.traits?.schema);
    assert.equal(cols[1].type.display, 'BIGINT NOT NULL');
    const nested = mapCmfDataType({
      type: 'ROW',
      nullable: true,
      fields: [
        { name: 'tags', fieldType: { type: 'ARRAY', nullable: true, elementType: { type: 'VARCHAR', nullable: true, length: 10 } } },
        { name: 'm', fieldType: { type: 'MAP', nullable: false, keyType: { type: 'VARCHAR', nullable: false, length: 2147483647 }, valueType: { type: 'DOUBLE', nullable: true } } },
      ],
    });
    assert.equal(nested.display, 'ROW<`tags` ARRAY<VARCHAR(10)>, `m` MAP<STRING NOT NULL, DOUBLE> NOT NULL>');
    assert.equal(mapCmfDataType({ type: 'TIMESTAMP_WITH_LOCAL_TIME_ZONE', nullable: true, precision: 3 }).display, 'TIMESTAMP_LTZ(3)');
    assert.equal(mapCmfDataType(undefined).root, 'UNKNOWN');
  });
});

describe('CMF rows and pagination', () => {
  it('maps op codes to row kinds (recorded changelog)', () => {
    const rows = mapCmfRows(res('results-changelog'));
    assert.deepEqual(
      rows.map((r) => r.kind),
      ['+I', '+I', '-U', '+U', '-U', '+U', '-U', '+U'],
    );
    assert.deepEqual(rows[3].values, ['1', '2']);
  });
  it('empty nextPageToken ends the result', () => {
    assert.equal(cmfNextToken(res('results-select')), undefined);
    const page = mapCmfResultPage([], res('results-select'), true);
    assert.equal(page.rows.length, 5);
    assert.equal(page.nextPageToken, undefined);
  });
  it('non-empty nextPageToken becomes the common page token', () => {
    assert.equal(mapCmfResultPage([], res('results-streaming-page1'), true).nextPageToken, 'dG9rZW4tcGFnZS0y');
  });
  it('inline results (SHOW) are a single page', () => {
    const s = st('statement-show-catalogs');
    const page = mapCmfResultPage(mapCmfSchema(s.status?.traits?.schema), s.result, false);
    assert.deepEqual(page.rows.map((r) => r.values[0]), ['_env_confluent-sql-shared', 'cloud']);
    assert.equal(page.nextPageToken, undefined);
    assert.equal(page.columns[0].name, 'catalog name');
  });
});

describe('CMF error mapping', () => {
  const map = (status: number, name: string, path = '/cmf/api/v1/environments/e/statements/x') =>
    mapCmfHttpError(status, fixture(`cmf/${name}.json`), JSON.stringify(fixture(`cmf/${name}.json`)), 'GET', path);

  it('400 validation -> StatementExecutionError with server text', () => {
    const e = map(400, 'error-400-insert-needs-checkpointing', '/cmf/api/v1/environments/e/statements');
    assert.ok(e instanceof StatementExecutionError);
    assert.match(e.message, /require checkpointing/);
  });
  it('404 statement vs environment', () => {
    assert.ok(map(404, 'error-404-statement') instanceof StatementExecutionError);
    const env = mapCmfHttpError(404, { errors: [{ message: "Environment 'x' not found." }] }, '', 'GET', '/cmf/api/v1/environments/x');
    assert.ok(env instanceof InvalidConfigurationError);
  });
  it('409 name conflict is detected for retry', () => {
    const e = map(409, 'error-409-exists', '/cmf/api/v1/environments/e/statements');
    assert.ok(isNameConflict(e));
    const other = mapCmfHttpError(409, { errors: [{ message: 'Compute pool is not running' }] }, '', 'POST', '/x');
    assert.ok(!isNameConflict(other));
  });
  it('auth, gone and server errors', () => {
    assert.ok(mapCmfHttpError(401, undefined, '', 'GET', '/x') instanceof AuthenticationError);
    assert.ok(mapCmfHttpError(403, { errors: [{ message: 'denied' }] }, '', 'GET', '/x') instanceof AuthorizationError);
    assert.match(mapCmfHttpError(410, undefined, '', 'GET', '/x').message, /nicht mehr verfügbar/);
    assert.ok(mapCmfHttpError(503, undefined, 'oops', 'GET', '/x') instanceof BackendError);
    assert.match(map(400, 'error-400-invalid-token').message, /Invalid or tampered token/);
  });
});
