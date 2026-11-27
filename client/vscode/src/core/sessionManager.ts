import type { SqlBackend } from './backend';
import type { ConnectionConfig } from './config';
import { SessionNotFoundError } from './errors';
import type { Logger } from './logger';
import type { SqlSession } from './types';

/** Query sessions run user statements; metadata sessions serve the catalog explorer. */
export type SessionPurpose = 'query' | 'metadata';

export interface BackendProvider {
  create(config: ConnectionConfig): SqlBackend;
}

interface Entry {
  config: ConnectionConfig;
  fingerprint: string;
  backend: SqlBackend;
  sessions: Map<SessionPurpose, Promise<SqlSession>>;
  heartbeats: Map<SessionPurpose, ReturnType<typeof setInterval>>;
}

export interface SessionManagerOptions {
  /** Interval for keep-alive of server-side sessions; 0 disables. */
  heartbeatMs?: (config: ConnectionConfig) => number;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
}

/**
 * Owns backends and sessions. Sessions are opened lazily, only kept in memory and closed on
 * dispose: after a restart nothing is restored.
 */
export class SessionManager {
  private readonly entries = new Map<string, Entry>();
  private disposed = false;

  constructor(
    private readonly provider: BackendProvider,
    private readonly logger: Logger,
    private readonly opts: SessionManagerOptions = {},
  ) {}

  /** Backend for a connection; recreated (old sessions closed) when the config changed. */
  backend(config: ConnectionConfig): SqlBackend {
    return this.entry(config).backend;
  }

  private entry(config: ConnectionConfig): Entry {
    const fingerprint = JSON.stringify(config);
    const existing = this.entries.get(config.name);
    if (existing && existing.fingerprint === fingerprint) {
      return existing;
    }
    if (existing) {
      void this.closeEntry(existing);
    }
    const e: Entry = {
      config,
      fingerprint,
      backend: this.provider.create(config),
      sessions: new Map(),
      heartbeats: new Map(),
    };
    this.entries.set(config.name, e);
    return e;
  }

  /** Returns the open session for the purpose or opens one (concurrent callers share it). */
  session(config: ConnectionConfig, purpose: SessionPurpose = 'query', signal?: AbortSignal): Promise<SqlSession> {
    if (this.disposed) {
      return Promise.reject(new Error('SessionManager wurde bereits beendet.'));
    }
    const e = this.entry(config);
    let p = e.sessions.get(purpose);
    if (!p) {
      p = e.backend.openSession({ name: `vscode-${purpose}` }, signal).then((s) => {
        this.logger.info(`Session geöffnet: ${config.name} (${purpose}${s.serverSide ? '' : ', clientseitig'})`);
        this.startHeartbeat(e, purpose, s);
        return s;
      });
      e.sessions.set(purpose, p);
      p.catch(() => {
        if (e.sessions.get(purpose) === p) {
          e.sessions.delete(purpose);
        }
      });
    }
    return p;
  }

  /** Runs fn with a session; reopens the session once if the server lost it. */
  async withSession<T>(
    config: ConnectionConfig,
    purpose: SessionPurpose,
    fn: (backend: SqlBackend, sessionId: string) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const s = await this.session(config, purpose, signal);
    const backend = this.backend(config);
    try {
      return await fn(backend, s.id);
    } catch (err) {
      if (!(err instanceof SessionNotFoundError)) {
        throw err;
      }
      this.logger.warn(`Session ${config.name}/${purpose} existiert nicht mehr, öffne neu.`);
      this.forget(config.name, purpose);
      const s2 = await this.session(config, purpose, signal);
      return fn(this.backend(config), s2.id);
    }
  }

  /** Drops a session without closing it (it is already gone on the server). */
  forget(name: string, purpose: SessionPurpose): void {
    const e = this.entries.get(name);
    if (!e) {
      return;
    }
    e.sessions.delete(purpose);
    this.stopHeartbeat(e, purpose);
  }

  hasSession(name: string, purpose: SessionPurpose): boolean {
    return !!this.entries.get(name)?.sessions.has(purpose);
  }

  private startHeartbeat(e: Entry, purpose: SessionPurpose, s: SqlSession): void {
    const ms = this.opts.heartbeatMs?.(e.config) ?? 0;
    if (!s.serverSide || !e.backend.heartbeat || ms <= 0) {
      return;
    }
    const si = this.opts.setInterval ?? setInterval;
    const timer = si(() => {
      e.backend.heartbeat!(s.id).catch((err: unknown) => {
        this.logger.warn(`Heartbeat ${e.config.name}/${purpose} fehlgeschlagen: ${String(err)}`);
        if (err instanceof SessionNotFoundError) {
          this.forget(e.config.name, purpose);
        }
      });
    }, ms);
    (timer as { unref?: () => void }).unref?.();
    e.heartbeats.set(purpose, timer);
  }

  private stopHeartbeat(e: Entry, purpose: SessionPurpose): void {
    const t = e.heartbeats.get(purpose);
    if (t) {
      (this.opts.clearInterval ?? clearInterval)(t);
      e.heartbeats.delete(purpose);
    }
  }

  private async closeEntry(e: Entry): Promise<void> {
    if (this.entries.get(e.config.name) === e) {
      this.entries.delete(e.config.name);
    }
    const sessions = [...e.sessions.entries()];
    e.sessions.clear();
    await Promise.all(
      sessions.map(async ([purpose, p]) => {
        this.stopHeartbeat(e, purpose);
        try {
          const s = await p;
          await e.backend.closeSession(s.id);
          this.logger.info(`Session geschlossen: ${e.config.name} (${purpose})`);
        } catch (err) {
          this.logger.warn(`Session ${e.config.name}/${purpose} konnte nicht geschlossen werden: ${String(err)}`);
        }
      }),
    );
    e.backend.dispose();
  }

  /** Closes the sessions of one connection (e.g. after it was edited or removed). */
  async closeConnection(name: string): Promise<void> {
    const e = this.entries.get(name);
    if (e) {
      await this.closeEntry(e);
    }
  }

  /** Closes all sessions; gives up after timeoutMs so deactivation never hangs. */
  async closeAll(timeoutMs = 5000): Promise<void> {
    this.disposed = true;
    const all = Promise.all([...this.entries.values()].map((e) => this.closeEntry(e)));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.logger.warn('Nicht alle Sessions konnten rechtzeitig geschlossen werden.');
        resolve();
      }, timeoutMs);
    });
    await Promise.race([all.then(() => undefined), timeout]);
    clearTimeout(timer);
  }
}
