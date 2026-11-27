import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { AuthProvider } from './auth';
import type { TlsConfig } from './config';
import type {
  FlinkSqlError} from './errors';
import {
  ConnectionError,
  OperationCancelledError,
  TimeoutError,
  errorForHttpStatus,
} from './errors';
import type { Logger } from './logger';
import type { Redactor } from './redact';

export interface TransportRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface TransportResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

/** Low-level HTTP transport; replaceable in tests. */
export interface HttpTransport {
  send(req: TransportRequest): Promise<TransportResponse>;
  dispose?(): void;
}

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

const TLS_ERROR_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_NOT_YET_VALID',
]);

/** node:http(s) based transport with keep-alive, TLS options, timeout and abort support. */
export class NodeHttpTransport implements HttpTransport {
  private readonly httpAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  private httpsAgent?: https.Agent;

  constructor(private readonly tls?: TlsConfig) {}

  private agentFor(url: URL): http.Agent {
    if (url.protocol === 'http:') {
      return this.httpAgent;
    }
    if (!this.httpsAgent) {
      const t = this.tls ?? {};
      this.httpsAgent = new https.Agent({
        keepAlive: true,
        maxSockets: 8,
        rejectUnauthorized: t.rejectUnauthorized !== false,
        ca: t.caFile ? fs.readFileSync(t.caFile) : undefined,
        cert: t.clientCertFile ? fs.readFileSync(t.clientCertFile) : undefined,
        key: t.clientKeyFile ? fs.readFileSync(t.clientKeyFile) : undefined,
      });
    }
    return this.httpsAgent;
  }

  send(req: TransportRequest): Promise<TransportResponse> {
    return new Promise<TransportResponse>((resolve, reject) => {
      if (req.signal?.aborted) {
        reject(new OperationCancelledError());
        return;
      }
      const url = new URL(req.url);
      let agent: http.Agent;
      try {
        agent = this.agentFor(url);
      } catch (e) {
        reject(new ConnectionError('TLS-Dateien der Verbindung können nicht gelesen werden.', { details: String(e) }));
        return;
      }
      const mod = url.protocol === 'https:' ? https : http;
      let settled = false;
      const finish = (fn: () => void): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          req.signal?.removeEventListener('abort', onAbort);
          fn();
        }
      };
      const r = mod.request(
        url,
        {
          method: req.method,
          headers: req.body !== undefined ? { ...req.headers, 'Content-Length': Buffer.byteLength(req.body) } : req.headers,
          agent,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > MAX_RESPONSE_BYTES) {
              r.destroy();
              finish(() => reject(new ConnectionError('Antwort des Servers ist zu groß.')));
              return;
            }
            chunks.push(c);
          });
          res.on('end', () =>
            finish(() => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') })),
          );
          res.on('error', (e) => finish(() => reject(e)));
        },
      );
      const timer = setTimeout(() => {
        r.destroy();
        finish(() => reject(new TimeoutError(`Keine Antwort innerhalb von ${Math.round(req.timeoutMs / 1000)} s.`)));
      }, req.timeoutMs);
      const onAbort = (): void => {
        r.destroy();
        finish(() => reject(new OperationCancelledError()));
      };
      req.signal?.addEventListener('abort', onAbort, { once: true });
      r.on('error', (e: NodeJS.ErrnoException) => finish(() => reject(mapNetworkError(e))));
      if (req.body !== undefined) {
        r.write(req.body);
      }
      r.end();
    });
  }

  dispose(): void {
    this.httpAgent.destroy();
    this.httpsAgent?.destroy();
  }
}

export function mapNetworkError(e: NodeJS.ErrnoException): FlinkSqlError {
  const code = e.code ?? '';
  const details = `${code} ${e.message}`;
  if (TLS_ERROR_CODES.has(code) || /certificate|SSL|TLS/i.test(e.message)) {
    return new ConnectionError('TLS-Verbindung fehlgeschlagen (Zertifikat ungültig oder nicht vertrauenswürdig).', { details, cause: e });
  }
  if (code === 'ECONNREFUSED') {
    return new ConnectionError('Server nicht erreichbar (Verbindung abgelehnt).', { details, cause: e });
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new ConnectionError('Server nicht gefunden (DNS).', { details, cause: e });
  }
  if (code === 'ETIMEDOUT') {
    return new TimeoutError('Zeitüberschreitung beim Verbindungsaufbau.', { details, cause: e });
  }
  return new ConnectionError('Netzwerkfehler bei der Verbindung zum Server.', { details, cause: e });
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Statuses that are returned instead of thrown (e.g. 404 for existence checks). */
  allowStatus?: number[];
  /** Use this absolute base instead of the client's base URL. */
  baseUrl?: string;
}

export interface JsonResponse<T> {
  status: number;
  body: T;
  headers: Record<string, string | string[] | undefined>;
}

/** Converts a failed response into a typed error; adapters supply their own. */
export type ErrorMapper = (status: number, body: unknown, rawText: string, method: string, path: string) => FlinkSqlError;

export const defaultErrorMapper: ErrorMapper = (status, _body, raw, method, path) =>
  errorForHttpStatus(status, undefined, `${method} ${path} -> HTTP ${status}: ${raw.slice(0, 2000)}`);

export interface HttpClientOptions {
  baseUrl: string;
  timeoutMs: number;
  auth: AuthProvider;
  redactor: Redactor;
  logger: Logger;
  transport: HttpTransport;
  errorMapper?: ErrorMapper;
}

/** JSON HTTP client with auth injection, typed errors and redacted logging. */
export class HttpClient {
  constructor(private readonly o: HttpClientOptions) {}

  get baseUrl(): string {
    return this.o.baseUrl;
  }

  async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<JsonResponse<T>> {
    const url = new URL((opts.baseUrl ?? this.o.baseUrl) + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) {
        url.searchParams.set(k, String(v));
      }
    }
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'flink-sql-vscode',
      ...(await this.o.auth.headers()),
    };
    let body: string | undefined;
    if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers['Content-Type'] = 'application/json';
    }
    const { redactor, logger } = this.o;
    const shownUrl = redactor.redactUrl(url.toString());
    logger.debug(`→ ${method} ${shownUrl} headers=${JSON.stringify(redactor.redactHeaders(headers))}`);
    const t0 = Date.now();
    const res = await this.o.transport.send({
      method,
      url: url.toString(),
      headers,
      body,
      timeoutMs: opts.timeoutMs ?? this.o.timeoutMs,
      signal: opts.signal,
    });
    logger.debug(`← ${res.status} ${method} ${shownUrl} (${Date.now() - t0} ms)`);

    let parsed: unknown = undefined;
    if (res.text.length) {
      try {
        parsed = JSON.parse(res.text);
      } catch {
        parsed = undefined;
      }
    }
    const ok = res.status >= 200 && res.status < 300;
    if (!ok && !opts.allowStatus?.includes(res.status)) {
      // Servers may echo request headers or credentials in error bodies: the mapper only ever
      // sees the redacted body, and the resulting error is redacted once more.
      const safeText = redactor.redact(res.text);
      let safeBody: unknown = undefined;
      try {
        safeBody = safeText.length ? JSON.parse(safeText) : undefined;
      } catch {
        safeBody = undefined;
      }
      logger.warn(`HTTP ${res.status} ${method} ${shownUrl}: ${safeText.slice(0, 2000)}`);
      const mapper = this.o.errorMapper ?? defaultErrorMapper;
      const err = mapper(res.status, safeBody, safeText, method, redactor.redactUrl(url.pathname));
      err.message = redactor.redact(err.message);
      throw err;
    }
    if (ok && res.text.length && parsed === undefined) {
      logger.warn(`Antwort ist kein JSON: ${method} ${shownUrl}`);
    }
    return { status: res.status, body: parsed as T, headers: res.headers };
  }

  dispose(): void {
    this.o.transport.dispose?.();
  }
}
