import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { MemorySecretStore, secretKey, type SecretKind } from '../src/core/auth';
import { validateConnectionConfig, type ConnectionConfig } from '../src/core/config';
import { OperationCancelledError } from '../src/core/errors';
import type { Logger } from '../src/core/logger';
import type { Clock } from '../src/core/polling';
import { Redactor } from '../src/core/redact';
import { SqlBackendFactory } from '../src/backends/factory';

/** Fixtures live in test/fixtures (not compiled); tests run from out-test/test. */
export function fixture<T = unknown>(name: string): T {
  const file = path.resolve(__dirname, '..', '..', 'test', 'fixtures', name);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

export interface MockResponse {
  status?: number;
  body?: unknown;
  /** Never answer (for timeout tests). */
  hang?: boolean;
}

export type Route = (req: RecordedRequest) => MockResponse | undefined;

export interface MockServer {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

/** Local HTTP server on a random port; unmatched routes answer 404 {"errors":[...]}. */
export async function startMockServer(route: Route): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const hanging: http.ServerResponse[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url ?? '/', 'http://localhost');
      const text = Buffer.concat(chunks).toString('utf8');
      const rec: RecordedRequest = {
        method: req.method ?? 'GET',
        path: u.pathname,
        query: u.searchParams,
        headers: req.headers,
        body: text ? JSON.parse(text) : undefined,
      };
      requests.push(rec);
      const r = route(rec) ?? { status: 404, body: { errors: [{ message: `no mock for ${rec.method} ${rec.path}` }] } };
      if (r.hang) {
        hanging.push(res);
        return;
      }
      const payload = r.body === undefined ? '' : JSON.stringify(r.body);
      res.writeHead(r.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(payload);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const h of hanging) {
          h.destroy();
        }
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Clock whose sleep only advances virtual time. */
export class FakeClock implements Clock {
  t = 0;
  readonly sleeps: number[] = [];
  now(): number {
    return this.t;
  }
  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new OperationCancelledError();
    }
    this.sleeps.push(ms);
    this.t += ms;
    await new Promise((r) => setImmediate(r));
    if (signal?.aborted) {
      throw new OperationCancelledError();
    }
  }
}

export class CapturingLogger implements Logger {
  readonly lines: string[] = [];
  debug(m: string): void {
    this.lines.push(`D ${m}`);
  }
  info(m: string): void {
    this.lines.push(`I ${m}`);
  }
  warn(m: string): void {
    this.lines.push(`W ${m}`);
  }
  error(m: string): void {
    this.lines.push(`E ${m}`);
  }
  get text(): string {
    return this.lines.join('\n');
  }
}

export function config(raw: Record<string, unknown>): ConnectionConfig {
  return validateConnectionConfig(raw).config;
}

export interface TestEnv {
  factory: SqlBackendFactory;
  secrets: MemorySecretStore;
  logger: CapturingLogger;
  redactor: Redactor;
  clock: FakeClock;
}

/** Factory with in-memory secrets, a capturing (redacting) logger and a fake clock. */
export async function testEnv(cfg: ConnectionConfig, secrets: Partial<Record<SecretKind, string>> = {}): Promise<TestEnv> {
  const store = new MemorySecretStore();
  for (const [k, v] of Object.entries(secrets)) {
    await store.store(secretKey(cfg.name, k as SecretKind), v!);
  }
  const redactor = new Redactor();
  const captured = new CapturingLogger();
  // Logger used by the code under test redacts like the extension's RedactingLogger.
  const logger: Logger = {
    debug: (m) => captured.debug(redactor.redact(m)),
    info: (m) => captured.info(redactor.redact(m)),
    warn: (m) => captured.warn(redactor.redact(m)),
    error: (m) => captured.error(redactor.redact(m)),
  };
  const clock = new FakeClock();
  const factory = new SqlBackendFactory({ secrets: store, redactor, logger, clock });
  return { factory, secrets: store, logger: captured, redactor, clock };
}
