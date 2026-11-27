import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MemorySecretStore, secretKey } from '../src/core/auth';
import { draftFromConfig, parseConnectionFormMessage, planSecrets, storedSecretFlags } from '../src/core/connectionForm';
import { validateConnectionConfig } from '../src/core/config';
import { config } from './helpers';

const base = { backendType: 'flink-sql-gateway', baseUrl: 'https://gw.example.invalid' };

describe('connection form messages', () => {
  it('accepts test/save with draft and secrets, drops empty secrets', () => {
    const m = parseConnectionFormMessage({ type: 'save', draft: { name: 'x' }, secrets: { password: '', bearerToken: 't', headers: { 'X-Key': 'v', 'X-Empty': '' } } });
    assert.deepEqual(m, { type: 'save', draft: { name: 'x' }, secrets: { bearerToken: 't', headers: { 'X-Key': 'v' } } });
  });
  it('rejects malformed messages', () => {
    for (const m of [
      { type: 'save' },
      { type: 'save', draft: [] },
      { type: 'test', draft: {}, secrets: { password: 5 } },
      { type: 'test', draft: {}, secrets: { headers: { 'bad header': 'v' } } },
      { type: 'pickFile', field: '/etc/passwd' },
      { type: 'exec' },
      { type: 'save', draft: { blob: 'x'.repeat(70000) }, secrets: {} },
    ]) {
      assert.equal(parseConnectionFormMessage(m), undefined, JSON.stringify(m).slice(0, 80));
    }
  });
});

describe('connection form secrets', () => {
  it('sends only stored-flags to the webview, never values', async () => {
    const c = config({ ...base, name: 'gw', authenticationType: 'customHeaders', customHeaders: [{ name: 'X-Key' }] });
    const store = new MemorySecretStore();
    await store.store(secretKey('gw', 'header:x-key'), 'super-secret');
    const flags = await storedSecretFlags(c, store);
    assert.deepEqual(flags, { password: false, bearerToken: false, headers: { 'X-Key': true } });
    assert.ok(!JSON.stringify({ flags, draft: draftFromConfig(c) }).includes('super-secret'));
  });

  it('keeps stored secrets when the field is left empty', async () => {
    const prev = config({ ...base, name: 'gw', authenticationType: 'bearerToken' });
    const store = new MemorySecretStore();
    await store.store(secretKey('gw', 'bearerToken'), 'old');
    const plan = await planSecrets(prev, prev, {}, store);
    assert.deepEqual(plan.store, {});
    assert.deepEqual(plan.missing, []);
    assert.deepEqual(plan.effective, { bearerToken: 'old' });
    assert.ok(!plan.deleteKeys.includes(secretKey('gw', 'bearerToken')));
  });

  it('moves secrets on rename and deletes the old keys', async () => {
    const prev = config({ ...base, name: 'old-name', authenticationType: 'basic', username: 'u' });
    const next = validateConnectionConfig({ ...base, name: 'new-name', authenticationType: 'basic', username: 'u' }).config;
    const store = new MemorySecretStore();
    await store.store(secretKey('old-name', 'password'), 'pw');
    const plan = await planSecrets(next, prev, {}, store);
    assert.deepEqual(plan.store, { password: 'pw' });
    assert.ok(plan.deleteKeys.includes(secretKey('old-name', 'password')));
  });

  it('deletes secrets the new auth type does not use and reports missing ones', async () => {
    const prev = config({ ...base, name: 'gw', authenticationType: 'bearerToken' });
    const next = config({ ...base, name: 'gw', authenticationType: 'basic', username: 'u' });
    const store = new MemorySecretStore();
    await store.store(secretKey('gw', 'bearerToken'), 'tok');
    const plan = await planSecrets(next, prev, {}, store);
    assert.deepEqual(plan.missing, ['password']);
    assert.ok(plan.deleteKeys.includes(secretKey('gw', 'bearerToken')));
    const typed = await planSecrets(next, prev, { password: 'pw' }, store);
    assert.deepEqual(typed.store, { password: 'pw' });
    assert.deepEqual(typed.missing, []);
  });

  it('requires secrets for a new connection', async () => {
    const c = config({ ...base, name: 'new', authenticationType: 'customHeaders', customHeaders: [{ name: 'X-Key' }] });
    const plan = await planSecrets(c, undefined, { headers: { 'x-key': 'v' } }, new MemorySecretStore());
    assert.deepEqual(plan.store, { 'header:x-key': 'v' });
    assert.deepEqual(plan.deleteKeys, []);
  });
});
