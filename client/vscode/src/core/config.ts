import { InvalidConfigurationError } from './errors';
import { BACKEND_TYPES, type BackendType } from './types';

export type AuthenticationType = 'none' | 'basic' | 'bearerToken' | 'customHeaders';
export const AUTHENTICATION_TYPES: readonly AuthenticationType[] = ['none', 'basic', 'bearerToken', 'customHeaders'];

export interface TlsConfig {
  /** Verify the server certificate (default true). Only disable for local test clusters. */
  rejectUnauthorized?: boolean;
  /** PEM file with additional CA certificates. */
  caFile?: string;
  /** PEM files for mutual TLS; the key must not be passphrase protected. */
  clientCertFile?: string;
  clientKeyFile?: string;
}

export interface CustomHeaderConfig {
  name: string;
  /** Secret header values live only in SecretStorage; `value` must then be absent. */
  secret: boolean;
  value?: string;
}

export interface CmfOptions {
  /** CMF Environment the statements run in. */
  environment: string;
  /** Compute pool for statements. */
  computePool: string;
  catalog?: string;
  database?: string;
  /** Prefix of generated statement names (lower case DNS label). */
  statementNamePrefix?: string;
  /** Default flinkConfiguration of every statement, e.g. execution.runtime-mode. */
  flinkConfiguration?: Record<string, string>;
  /** Default session properties (spec.properties) of every statement. */
  properties?: Record<string, string>;
  /** Delete statements created in a session when it closes (default true). */
  deleteStatementsOnClose?: boolean;
}

export interface GatewayOptions {
  /** REST API version: auto detects the highest common version (default). */
  apiVersion?: 'auto' | 'v1' | 'v2' | 'v3' | 'v4';
  sessionName?: string;
  sessionProperties?: Record<string, string>;
  /** Session heartbeat interval in ms (default 60000, 0 disables). */
  heartbeatIntervalMs?: number;
}

/** Non-secret connection settings; persisted in VS Code settings. */
export interface ConnectionConfig {
  name: string;
  backendType: BackendType;
  baseUrl: string;
  /** Optional Flink REST API (JobManager) URL; used by the SQL Gateway backend for job listing. */
  restApiUrl?: string;
  authenticationType: AuthenticationType;
  /** User name for basic auth (not secret). */
  username?: string;
  customHeaders?: CustomHeaderConfig[];
  requestTimeout: number;
  tls?: TlsConfig;
  cmf?: CmfOptions;
  gateway?: GatewayOptions;
}

export const DEFAULT_REQUEST_TIMEOUT = 30000;

/** Keys that indicate a secret was put into settings by mistake. */
const FORBIDDEN_KEYS = /^(password|passwd|pwd|token|bearertoken|bearer|apikey|api_key|secret|clientsecret|authorization)$/i;

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$/;
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const DNS_LABEL_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

export interface ValidationResult {
  config: ConnectionConfig;
  warnings: string[];
}

function findForbiddenKeys(value: unknown, path: string, out: string[]): void {
  if (!value || typeof value !== 'object') {
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const p = path ? `${path}.${k}` : k;
    if (FORBIDDEN_KEYS.test(k)) {
      out.push(p);
    }
    // Settings maps like flinkConfiguration are free form; only check structure, not values.
    findForbiddenKeys(v, p, out);
  }
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || host === '::1' || /^127\./.test(host);
}

/** Validates an http(s) URL; returns the normalised URL without trailing slash. */
export function validateUrl(raw: unknown, field: string, issues: string[]): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') {
    issues.push(`${field} fehlt.`);
    return undefined;
  }
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    issues.push(`${field} ist keine gültige URL.`);
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    issues.push(`${field} muss mit http:// oder https:// beginnen.`);
  }
  if (u.username || u.password) {
    issues.push(`${field} darf keine Zugangsdaten enthalten; nutze die Authentifizierung der Verbindung.`);
  }
  if (u.search || u.hash) {
    issues.push(`${field} darf keine Query-Parameter oder Fragmente enthalten.`);
  }
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

function stringMap(raw: unknown, field: string, issues: string[]): Record<string, string> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    issues.push(`${field} muss ein Objekt mit String-Werten sein.`);
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') {
      issues.push(`${field}.${k} muss ein String sein.`);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function optString(raw: unknown, field: string, issues: string[]): string | undefined {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  if (typeof raw !== 'string') {
    issues.push(`${field} muss ein String sein.`);
    return undefined;
  }
  return raw;
}

/**
 * Validates and normalises a raw connection object (from settings or the add-connection wizard).
 * Throws InvalidConfigurationError listing all problems.
 */
export function validateConnectionConfig(raw: unknown): ValidationResult {
  const issues: string[] = [];
  const warnings: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InvalidConfigurationError('Die Verbindungskonfiguration muss ein Objekt sein.');
  }
  const r = raw as Record<string, unknown>;

  const forbidden: string[] = [];
  findForbiddenKeys(
    { ...r, cmf: undefined, gateway: undefined, customHeaders: undefined },
    '',
    forbidden,
  );
  if (Array.isArray(r.customHeaders)) {
    r.customHeaders.forEach((h, i) => {
      if (h && typeof h === 'object') {
        for (const k of Object.keys(h)) {
          // `secret` is the boolean flag of a header, not a secret value.
          if (k !== 'secret' && FORBIDDEN_KEYS.test(k)) {
            forbidden.push(`customHeaders[${i}].${k}`);
          }
        }
      }
    });
  }
  if (forbidden.length) {
    issues.push(
      `Secrets gehören nicht in die Einstellungen (${forbidden.join(', ')}). ` +
        'Speichere sie mit „Flink SQL: Add Connection“ im sicheren Speicher.',
    );
  }

  const name = typeof r.name === 'string' ? r.name.trim() : '';
  if (!NAME_RE.test(name)) {
    issues.push('name fehlt oder enthält ungültige Zeichen (erlaubt: Buchstaben, Ziffern, Leerzeichen, . _ -; max. 63).');
  }

  const backendType = r.backendType as BackendType;
  if (!BACKEND_TYPES.includes(backendType)) {
    issues.push(`backendType muss einer von ${BACKEND_TYPES.join(', ')} sein.`);
  }

  const baseUrl = validateUrl(r.baseUrl, 'baseUrl', issues);
  const restApiUrl = r.restApiUrl === undefined || r.restApiUrl === '' ? undefined : validateUrl(r.restApiUrl, 'restApiUrl', issues);

  const authenticationType = (r.authenticationType ?? 'none') as AuthenticationType;
  if (!AUTHENTICATION_TYPES.includes(authenticationType)) {
    issues.push(`authenticationType muss einer von ${AUTHENTICATION_TYPES.join(', ')} sein.`);
  }
  const username = optString(r.username, 'username', issues);
  if (authenticationType === 'basic' && !username) {
    issues.push('username ist für basic-Authentifizierung erforderlich.');
  }

  let customHeaders: CustomHeaderConfig[] | undefined;
  if (r.customHeaders !== undefined) {
    if (!Array.isArray(r.customHeaders)) {
      issues.push('customHeaders muss eine Liste sein.');
    } else {
      customHeaders = [];
      r.customHeaders.forEach((h, i) => {
        const hh = (h ?? {}) as Record<string, unknown>;
        const hn = typeof hh.name === 'string' ? hh.name.trim() : '';
        if (!HEADER_NAME_RE.test(hn)) {
          issues.push(`customHeaders[${i}].name ist kein gültiger Header-Name.`);
          return;
        }
        const secret = hh.secret !== false;
        if (secret && hh.value !== undefined) {
          issues.push(`customHeaders[${i}] ist als geheim markiert; der Wert darf nicht in den Einstellungen stehen.`);
          return;
        }
        if (!secret && typeof hh.value !== 'string') {
          issues.push(`customHeaders[${i}].value fehlt.`);
          return;
        }
        customHeaders!.push({ name: hn, secret, value: secret ? undefined : (hh.value as string) });
      });
    }
  }
  if (authenticationType === 'customHeaders' && !customHeaders?.length) {
    issues.push('customHeaders-Authentifizierung braucht mindestens einen Header.');
  }

  let requestTimeout = DEFAULT_REQUEST_TIMEOUT;
  if (r.requestTimeout !== undefined) {
    if (typeof r.requestTimeout !== 'number' || !Number.isFinite(r.requestTimeout) || r.requestTimeout < 1000 || r.requestTimeout > 600000) {
      issues.push('requestTimeout muss eine Zahl zwischen 1000 und 600000 (ms) sein.');
    } else {
      requestTimeout = Math.round(r.requestTimeout);
    }
  }

  let tls: TlsConfig | undefined;
  if (r.tls !== undefined) {
    const t = (r.tls ?? {}) as Record<string, unknown>;
    if (typeof t !== 'object') {
      issues.push('tls muss ein Objekt sein.');
    } else {
      tls = {
        rejectUnauthorized: t.rejectUnauthorized === undefined ? undefined : t.rejectUnauthorized !== false,
        caFile: optString(t.caFile, 'tls.caFile', issues),
        clientCertFile: optString(t.clientCertFile, 'tls.clientCertFile', issues),
        clientKeyFile: optString(t.clientKeyFile, 'tls.clientKeyFile', issues),
      };
      if (!!tls.clientCertFile !== !!tls.clientKeyFile) {
        issues.push('tls.clientCertFile und tls.clientKeyFile müssen gemeinsam gesetzt werden.');
      }
      if (tls.rejectUnauthorized === false) {
        warnings.push('TLS-Zertifikatsprüfung ist deaktiviert. Nur für lokale Testcluster verwenden.');
      }
    }
  }

  if (baseUrl && authenticationType !== 'none') {
    const u = new URL(baseUrl);
    if (u.protocol === 'http:' && !isLoopback(u.hostname)) {
      warnings.push('Zugangsdaten werden unverschlüsselt über http:// übertragen. Verwende https://.');
    }
  }

  let cmf: CmfOptions | undefined;
  let gateway: GatewayOptions | undefined;
  if (backendType === 'cmf-rest-sql') {
    const c = (r.cmf ?? {}) as Record<string, unknown>;
    const environment = optString(c.environment, 'cmf.environment', issues);
    const computePool = optString(c.computePool, 'cmf.computePool', issues);
    if (!environment) {
      issues.push('cmf.environment (CMF Environment) ist erforderlich.');
    }
    if (!computePool) {
      issues.push('cmf.computePool (Compute Pool) ist erforderlich.');
    }
    const prefix = optString(c.statementNamePrefix, 'cmf.statementNamePrefix', issues) ?? 'vscode';
    if (!DNS_LABEL_RE.test(prefix) || prefix.length > 30) {
      issues.push('cmf.statementNamePrefix muss ein DNS-Label sein (a-z, 0-9, -; max. 30).');
    }
    cmf = {
      environment: environment ?? '',
      computePool: computePool ?? '',
      catalog: optString(c.catalog, 'cmf.catalog', issues),
      database: optString(c.database, 'cmf.database', issues),
      statementNamePrefix: prefix,
      flinkConfiguration: stringMap(c.flinkConfiguration, 'cmf.flinkConfiguration', issues),
      properties: stringMap(c.properties, 'cmf.properties', issues),
      deleteStatementsOnClose: c.deleteStatementsOnClose !== false,
    };
  } else if (backendType === 'flink-sql-gateway') {
    const g = (r.gateway ?? {}) as Record<string, unknown>;
    const apiVersion = (g.apiVersion ?? 'auto') as GatewayOptions['apiVersion'];
    if (!['auto', 'v1', 'v2', 'v3', 'v4'].includes(apiVersion as string)) {
      issues.push('gateway.apiVersion muss auto, v1, v2, v3 oder v4 sein.');
    }
    let heartbeatIntervalMs: number | undefined;
    if (g.heartbeatIntervalMs !== undefined) {
      if (typeof g.heartbeatIntervalMs !== 'number' || g.heartbeatIntervalMs < 0) {
        issues.push('gateway.heartbeatIntervalMs muss eine Zahl >= 0 sein.');
      } else {
        heartbeatIntervalMs = g.heartbeatIntervalMs;
      }
    }
    gateway = {
      apiVersion,
      sessionName: optString(g.sessionName, 'gateway.sessionName', issues),
      sessionProperties: stringMap(g.sessionProperties, 'gateway.sessionProperties', issues),
      heartbeatIntervalMs,
    };
  }

  if (issues.length) {
    throw new InvalidConfigurationError(
      `Ungültige Verbindung „${name || '?'}“: ${issues.join(' ')}`,
      { details: issues.join('\n') },
    );
  }

  return {
    config: {
      name,
      backendType,
      baseUrl: baseUrl!,
      restApiUrl,
      authenticationType,
      username,
      customHeaders,
      requestTimeout,
      tls,
      cmf,
      gateway,
    },
    warnings,
  };
}
