import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { toCsv, toJson } from '../src/core/export';
import { makeDataType } from '../src/core/flinkTypes';
import { leadingKeyword, selectTableSql, splitStatements, statementAt } from '../src/core/sqlText';
import type { ResultColumn } from '../src/core/types';
import { parseWebviewMessage } from '../src/core/webviewProtocol';

describe('SQL splitting', () => {
  it('splits on top-level semicolons only', () => {
    const sql = `SELECT 'a;b' AS x; -- c;omment
SELECT "q;" FROM \`t;1\`; /* block; */ SELECT 3`;
    assert.deepEqual(
      splitStatements(sql).map((s) => s.text),
      ["SELECT 'a;b' AS x", '-- c;omment\nSELECT "q;" FROM `t;1`', '/* block; */ SELECT 3'],
    );
  });
  it('drops comment-only and empty statements, handles doubled quotes', () => {
    assert.deepEqual(splitStatements("-- only\n;; SELECT 'it''s;ok';").map((s) => s.text), ["SELECT 'it''s;ok'"]);
  });
  it('finds the statement at the cursor', () => {
    const sql = 'SELECT 1;\n\nSELECT 2;\nSELECT 3';
    assert.equal(statementAt(sql, 0)?.text, 'SELECT 1');
    assert.equal(statementAt(sql, sql.indexOf('2'))?.text, 'SELECT 2');
    assert.equal(statementAt(sql, sql.indexOf('2') + 2)?.text, 'SELECT 2'); // right after ';'
    assert.equal(statementAt(sql, sql.length)?.text, 'SELECT 3');
  });
  it('reads the leading keyword behind comments', () => {
    assert.equal(leadingKeyword('/* x */ -- y\n explain select 1'), 'EXPLAIN');
  });
  it('builds a quoted preview query for a table', () => {
    assert.equal(
      selectTableSql({ catalog: 'cloud', database: 'kaf`ka', table: 'orders' }, 7),
      'SELECT *\nFROM `cloud`.`kaf``ka`.`orders`\nLIMIT 7;\n',
    );
  });
});

const cols: ResultColumn[] = [
  { name: 'id', type: makeDataType({ root: 'INTEGER', nullable: false }) },
  { name: 'name', type: makeDataType({ root: 'VARCHAR', nullable: true, length: 2147483647 }) },
];

describe('export', () => {
  it('writes RFC 4180 CSV with row kind and formula protection', () => {
    const csv = toCsv(cols, [{ kind: '+I', values: [1, 'a,"b"'] }, { kind: '-D', values: [-2, '=HYPERLINK("x")'] }], true);
    assert.equal(csv, 'row_kind,id,name\r\n+I,1,"a,""b"""\r\n-D,-2,"\'=HYPERLINK(""x"")"\r\n');
  });
  it('writes JSON with schema and rows', () => {
    const json = JSON.parse(toJson(cols, [{ kind: '+I', values: [1, null] }], false));
    assert.deepEqual(json, { columns: [{ name: 'id', type: 'INT NOT NULL' }, { name: 'name', type: 'STRING' }], rows: [{ id: 1, name: null }] });
  });
});

describe('webview message validation', () => {
  it('accepts known messages', () => {
    assert.deepEqual(parseWebviewMessage({ type: 'page', page: 3 }), { type: 'page', page: 3 });
    assert.deepEqual(parseWebviewMessage({ type: 'export', format: 'csv', extra: 'ignored' }), { type: 'export', format: 'csv' });
    assert.deepEqual(parseWebviewMessage({ type: 'setLimit', limit: 1000 }), { type: 'setLimit', limit: 1000 });
    assert.deepEqual(parseWebviewMessage({ type: 'run', sql: 'SELECT 1' }), { type: 'run', sql: 'SELECT 1' });
  });
  it('rejects unknown types and invalid values', () => {
    for (const m of [
      null,
      'cancel',
      [],
      { type: 'eval', code: 'x' },
      { type: 'page', page: -1 },
      { type: 'page', page: 1.5 },
      { type: 'pageSize', size: 7 },
      { type: 'setLimit', limit: 1e9 },
      { type: 'export', format: 'xlsx' },
      { type: 'selectResult', id: '../../etc' },
      { type: 'run', sql: '   ' },
      { type: 'run', sql: 42 },
      { type: 'run', sql: 'x'.repeat(200_001) },
    ]) {
      assert.equal(parseWebviewMessage(m), undefined, JSON.stringify(m));
    }
  });
});
