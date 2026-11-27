import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SqlBackend } from '../src/core/backend';
import { OperationCancelledError, TimeoutError } from '../src/core/errors';
import { StatementExecutor } from '../src/core/executor';
import { PollRegistry, backoffDelay, poll } from '../src/core/polling';
import { ResultStream } from '../src/core/resultStream';
import type { OperationStatus, QueryResultPage, SqlOperation } from '../src/core/types';
import { FakeClock } from './helpers';

const noJitter = { initialMs: 100, maxMs: 1000, factor: 2, jitter: 0 };

describe('backoff', () => {
  it('grows exponentially and is capped', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5].map((a) => backoffDelay(a, noJitter)), [100, 200, 400, 800, 1000, 1000]);
  });
  it('applies bounded jitter', () => {
    const o = { ...noJitter, jitter: 0.1 };
    assert.equal(backoffDelay(1, o, () => 0), 180);
    assert.equal(backoffDelay(1, o, () => 1), 220);
  });
});

describe('poll', () => {
  it('polls until the condition holds, sleeping with backoff', async () => {
    const clock = new FakeClock();
    let n = 0;
    const v = await poll(async () => ++n, { until: (x) => x === 4, timeoutMs: 10000, clock, backoff: noJitter });
    assert.equal(v, 4);
    assert.deepEqual(clock.sleeps, [200, 400, 800]);
  });
  it('resets backoff when progress is made', async () => {
    const clock = new FakeClock();
    let n = 0;
    await poll(async () => ++n, { until: (x) => x === 4, timeoutMs: 10000, clock, backoff: noJitter, resetWhen: (x) => x === 2 });
    assert.deepEqual(clock.sleeps, [200, 100, 200]);
  });
  it('times out', async () => {
    const clock = new FakeClock();
    await assert.rejects(poll(async () => 0, { until: () => false, timeoutMs: 1500, clock, backoff: noJitter }), TimeoutError);
    assert.ok(clock.now() <= 1500);
  });
  it('stops on abort', async () => {
    const clock = new FakeClock();
    const ctrl = new AbortController();
    let n = 0;
    await assert.rejects(
      poll(async () => {
        if (++n === 3) ctrl.abort();
        return n;
      }, { until: () => false, timeoutMs: 1e9, clock, signal: ctrl.signal, backoff: noJitter }),
      OperationCancelledError,
    );
    assert.equal(n, 3);
  });
});

describe('PollRegistry / StatementExecutor', () => {
  it('runs one loop per key and shares the promise', async () => {
    const reg = new PollRegistry();
    let starts = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const loop = async () => {
      starts++;
      await gate;
      return 'done';
    };
    const a = reg.run('k', loop);
    const b = reg.run('k', loop);
    assert.equal(a, b);
    assert.equal(reg.size, 1);
    release();
    assert.equal(await a, 'done');
    assert.equal(starts, 1);
    assert.equal(reg.size, 0);
  });

  it('prevents parallel status polling for the same operation and disposes cleanly', async () => {
    const clock = new FakeClock();
    let calls = 0;
    const backend = {
      getOperationStatus: async (): Promise<OperationStatus> => {
        calls++;
        return { state: 'running', resultsAvailable: false, nativeState: 'RUNNING' };
      },
    } as unknown as SqlBackend;
    const op: SqlOperation = { sessionId: 's', operationId: 'o', statement: 'x', submittedAt: 0 };
    const ex = new StatementExecutor('t');
    const p1 = ex.waitFor(backend, op, { timeoutMs: 1e9, clock });
    const p2 = ex.waitFor(backend, op, { timeoutMs: 1e9, clock });
    assert.equal(p1, p2);
    assert.equal(ex.activeLoops, 1);
    await new Promise((r) => setImmediate(r));
    ex.dispose();
    await assert.rejects(p1, OperationCancelledError);
    const before = calls;
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, before, 'no polling after dispose');
  });

  it('settles on results, terminal state or detached jobs', async () => {
    const clock = new FakeClock();
    const seq: OperationStatus[] = [
      { state: 'pending', resultsAvailable: false, nativeState: 'PENDING' },
      { state: 'running', resultsAvailable: false, detached: true, nativeState: 'RUNNING' },
    ];
    const backend = { getOperationStatus: async () => seq.shift()! } as unknown as SqlBackend;
    const seen: string[] = [];
    const st = await new StatementExecutor('t').waitFor(backend, { sessionId: 's', operationId: 'o', statement: '', submittedAt: 0 }, {
      timeoutMs: 1e6,
      clock,
      onStatus: (s) => seen.push(s.nativeState),
    });
    assert.equal(st.detached, true);
    assert.deepEqual(seen, ['PENDING', 'RUNNING']);
  });
});

function pagedBackend(pages: QueryResultPage[]) {
  const tokens: (string | undefined)[] = [];
  return {
    tokens,
    backend: {
      fetchResults: async (_s: string, _o: string, token?: string) => {
        tokens.push(token);
        const p = pages.shift();
        if (!p) throw new Error('no more pages');
        return p;
      },
    },
  };
}

const page = (n: number, next: string | undefined, notReady = false): QueryResultPage => ({
  columns: [],
  rows: Array.from({ length: n }, (_, i) => ({ kind: '+I' as const, values: [i] })),
  nextPageToken: next,
  notReady,
  hasRows: true,
});

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 1000 && !cond(); i++) await new Promise((r) => setImmediate(r));
};

describe('ResultStream (pagination, limits, streaming)', () => {
  it('fetches all pages of a bounded result and forwards tokens', async () => {
    const { backend, tokens } = pagedBackend([page(2, 't1'), page(2, 't2'), page(1, undefined)]);
    const s = new ResultStream(backend, 's', 'o', { maxRows: 100, rolling: false, clock: new FakeClock() });
    s.start();
    await until(() => s.snapshot().phase === 'complete');
    assert.equal(s.snapshot().rowCount, 5);
    assert.deepEqual(tokens, [undefined, 't1', 't2']);
    assert.equal(s.snapshot().hasMore, false);
  });

  it('pauses at the row limit and continues on loadMore', async () => {
    const { backend } = pagedBackend([page(3, 't1'), page(3, 't2'), page(3, undefined)]);
    const s = new ResultStream(backend, 's', 'o', { maxRows: 3, rolling: false, clock: new FakeClock() });
    s.start();
    await until(() => s.snapshot().phase === 'paused');
    assert.deepEqual([s.snapshot().rowCount, s.snapshot().limitReached], [3, true]);
    s.loadMore();
    await until(() => s.snapshot().rowCount === 6 && s.snapshot().phase === 'paused');
    assert.equal(s.snapshot().rowCount, 6);
  });

  it('keeps only the newest rows for unbounded results and detects changelogs', async () => {
    const pages = [page(3, 'a'), page(3, 'b'), { ...page(0, 'c'), rows: [{ kind: '-U' as const, values: [9] }] }, page(0, undefined)];
    const { backend } = pagedBackend(pages);
    const s = new ResultStream(backend, 's', 'o', { maxRows: 4, rolling: true, clock: new FakeClock() });
    s.start();
    await until(() => s.snapshot().phase === 'complete');
    const snap = s.snapshot();
    assert.equal(snap.rowCount, 4);
    assert.equal(snap.dropped, 3);
    assert.equal(snap.totalReceived, 7);
    assert.equal(snap.changelog, true);
    assert.deepEqual(s.slice(3, 1)[0].values, [9]);
  });

  it('backs off while the backend has no data', async () => {
    const clock = new FakeClock();
    const { backend } = pagedBackend([page(0, '0', true), page(0, '0', true), page(0, '0'), page(1, undefined)]);
    const s = new ResultStream(backend, 's', 'o', { maxRows: 10, rolling: true, clock, emptyBackoff: noJitter });
    s.start();
    await until(() => s.snapshot().phase === 'complete');
    assert.deepEqual(clock.sleeps, [100, 200, 400]);
  });

  it('stop() ends fetching (cancellation) without an error', async () => {
    const clock = new FakeClock();
    const backend = { fetchResults: async () => page(0, 'x', true) };
    const s = new ResultStream(backend, 's', 'o', { maxRows: 10, rolling: true, clock });
    s.start();
    await until(() => clock.sleeps.length > 2);
    await s.stop();
    assert.equal(s.snapshot().phase, 'stopped');
    assert.equal(s.snapshot().error, undefined);
  });

  it('reports backend errors', async () => {
    const backend = {
      fetchResults: async () => {
        throw new TimeoutError('zu langsam');
      },
    };
    const s = new ResultStream(backend, 's', 'o', { maxRows: 10, rolling: false, clock: new FakeClock() });
    s.start();
    await until(() => s.snapshot().phase === 'error');
    assert.equal(s.snapshot().error, 'zu langsam');
  });
});
