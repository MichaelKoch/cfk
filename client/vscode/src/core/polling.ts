import { OperationCancelledError, TimeoutError } from './errors';

/** Time source; injectable so tests run without real waiting. */
export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new OperationCancelledError());
        return;
      }
      const t = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(t);
        reject(new OperationCancelledError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};

export interface BackoffOptions {
  initialMs: number;
  maxMs: number;
  factor: number;
  /** Relative jitter 0..1 to avoid synchronised polling. */
  jitter: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { initialMs: 300, maxMs: 5000, factor: 1.6, jitter: 0.1 };

/** Delay before poll attempt `attempt` (0-based). */
export function backoffDelay(attempt: number, o: BackoffOptions = DEFAULT_BACKOFF, random: () => number = Math.random): number {
  const base = Math.min(o.maxMs, o.initialMs * Math.pow(o.factor, Math.max(0, attempt)));
  const j = base * o.jitter * (random() * 2 - 1);
  return Math.max(0, Math.round(Math.min(o.maxMs, base + j)));
}

export interface PollOptions<T> {
  /** Called with each polled value; return true to stop. */
  until: (value: T) => boolean;
  timeoutMs: number;
  signal?: AbortSignal;
  backoff?: BackoffOptions;
  clock?: Clock;
  random?: () => number;
  onValue?: (value: T, attempt: number) => void;
  /** Reset backoff to the initial delay when this returns true (e.g. progress was made). */
  resetWhen?: (value: T) => boolean;
  timeoutMessage?: string;
}

/** Polls `fn` with exponential backoff until `until` holds, the timeout elapses or the signal aborts. */
export async function poll<T>(fn: (signal?: AbortSignal) => Promise<T>, o: PollOptions<T>): Promise<T> {
  const clock = o.clock ?? realClock;
  const started = clock.now();
  let attempt = 0;
  for (;;) {
    if (o.signal?.aborted) {
      throw new OperationCancelledError();
    }
    const value = await fn(o.signal);
    o.onValue?.(value, attempt);
    if (o.until(value)) {
      return value;
    }
    attempt = o.resetWhen?.(value) ? 0 : attempt + 1;
    const delay = backoffDelay(attempt, o.backoff, o.random);
    const elapsed = clock.now() - started;
    if (elapsed + delay > o.timeoutMs) {
      throw new TimeoutError(o.timeoutMessage ?? `Zeitüberschreitung nach ${Math.round(o.timeoutMs / 1000)} s.`);
    }
    await clock.sleep(delay, o.signal);
  }
}

/**
 * Ensures at most one polling loop per key (e.g. connection/session/operation).
 * A second caller for a running key gets the same promise; dispose() aborts all loops.
 */
export class PollRegistry {
  private readonly running = new Map<string, { promise: Promise<unknown>; ctrl: AbortController }>();

  run<T>(key: string, loop: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const existing = this.running.get(key);
    if (existing) {
      return existing.promise as Promise<T>;
    }
    const ctrl = new AbortController();
    const promise = loop(ctrl.signal).finally(() => {
      if (this.running.get(key)?.ctrl === ctrl) {
        this.running.delete(key);
      }
    });
    this.running.set(key, { promise, ctrl });
    return promise;
  }

  isRunning(key: string): boolean {
    return this.running.has(key);
  }

  abort(key: string): void {
    this.running.get(key)?.ctrl.abort();
  }

  get size(): number {
    return this.running.size;
  }

  dispose(): void {
    for (const { ctrl } of this.running.values()) {
      ctrl.abort();
    }
    this.running.clear();
  }
}

/** Combines several abort signals into one. */
export function anySignal(...signals: (AbortSignal | undefined)[]): AbortSignal {
  const ctrl = new AbortController();
  for (const s of signals) {
    if (!s) {
      continue;
    }
    if (s.aborted) {
      ctrl.abort();
      break;
    }
    s.addEventListener('abort', () => ctrl.abort(), { once: true });
  }
  return ctrl.signal;
}
