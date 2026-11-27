// Connection editor (webview form) protocol and secret handling.
// The webview may SEND secrets the user typed; the extension never sends secret values back,
// only whether a secret is stored.

import { secretKey, secretKinds, type SecretKind, type SecretStore } from './auth';
import type { ConnectionConfig } from './config';

/** Secrets typed into the form; empty or missing = keep the stored value. */
export interface FormSecrets {
  password?: string;
  bearerToken?: string;
  /** Header name -> value, for headers marked secret. */
  headers?: Record<string, string>;
}

export type ConnectionFormMessage =
  | { type: 'ready' }
  | { type: 'cancel' }
  | { type: 'pickFile'; field: 'caFile' | 'clientCertFile' | 'clientKeyFile' }
  | { type: 'test' | 'save'; draft: Record<string, unknown>; secrets: FormSecrets };

/** Extension -> webview: initial state; secrets only as "stored" flags. */
export interface ConnectionFormInit {
  type: 'init';
  mode: 'add' | 'edit';
  draft: Record<string, unknown>;
  storedSecrets: { password: boolean; bearerToken: boolean; headers: Record<string, boolean> };
  existingNames: string[];
}

const MAX_SECRET = 16 * 1024;
const MAX_DRAFT = 64 * 1024;

function parseSecrets(raw: unknown): FormSecrets | undefined {
  if (raw === undefined) {
    return {};
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const out: FormSecrets = {};
  for (const k of ['password', 'bearerToken'] as const) {
    const v = r[k];
    if (v === undefined || v === '') {
      continue;
    }
    if (typeof v !== 'string' || v.length > MAX_SECRET) {
      return undefined;
    }
    out[k] = v;
  }
  if (r.headers !== undefined) {
    if (!r.headers || typeof r.headers !== 'object' || Array.isArray(r.headers)) {
      return undefined;
    }
    out.headers = {};
    for (const [name, v] of Object.entries(r.headers as Record<string, unknown>)) {
      if (v === undefined || v === '') {
        continue;
      }
      if (typeof v !== 'string' || v.length > MAX_SECRET || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(name)) {
        return undefined;
      }
      out.headers[name] = v;
    }
  }
  return out;
}

/** Validates the shape of messages from the connection editor webview. */
export function parseConnectionFormMessage(raw: unknown): ConnectionFormMessage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const m = raw as Record<string, unknown>;
  switch (m.type) {
    case 'ready':
    case 'cancel':
      return { type: m.type };
    case 'pickFile':
      return m.field === 'caFile' || m.field === 'clientCertFile' || m.field === 'clientKeyFile' ? { type: 'pickFile', field: m.field } : undefined;
    case 'test':
    case 'save': {
      if (!m.draft || typeof m.draft !== 'object' || Array.isArray(m.draft) || JSON.stringify(m.draft).length > MAX_DRAFT) {
        return undefined;
      }
      const secrets = parseSecrets(m.secrets);
      return secrets ? { type: m.type, draft: m.draft as Record<string, unknown>, secrets } : undefined;
    }
    default:
      return undefined;
  }
}

/** Form draft for an existing connection (the config itself; it never contains secrets). */
export function draftFromConfig(c: ConnectionConfig | undefined): Record<string, unknown> {
  if (!c) {
    return { backendType: 'cmf-rest-sql', authenticationType: 'none', requestTimeout: 30000, cmf: { deleteStatementsOnClose: true }, gateway: { apiVersion: 'auto' } };
  }
  return JSON.parse(JSON.stringify(c)) as Record<string, unknown>;
}

export async function storedSecretFlags(c: ConnectionConfig | undefined, store: SecretStore): Promise<ConnectionFormInit['storedSecrets']> {
  const flags: ConnectionFormInit['storedSecrets'] = { password: false, bearerToken: false, headers: {} };
  if (!c) {
    return flags;
  }
  flags.password = !!(await store.get(secretKey(c.name, 'password')));
  flags.bearerToken = !!(await store.get(secretKey(c.name, 'bearerToken')));
  for (const h of c.customHeaders ?? []) {
    if (h.secret) {
      flags.headers[h.name] = !!(await store.get(secretKey(c.name, `header:${h.name.toLowerCase()}`)));
    }
  }
  return flags;
}

/** Secret kinds the config actually uses. */
export function requiredSecretKinds(c: ConnectionConfig): SecretKind[] {
  const kinds: SecretKind[] = [];
  if (c.authenticationType === 'basic') {
    kinds.push('password');
  }
  if (c.authenticationType === 'bearerToken') {
    kinds.push('bearerToken');
  }
  for (const h of c.customHeaders ?? []) {
    if (h.secret) {
      kinds.push(`header:${h.name.toLowerCase()}`);
    }
  }
  return kinds;
}

export interface SecretPlan {
  /** Values to store under the (new) connection name. */
  store: Partial<Record<SecretKind, string>>;
  /** SecretStorage keys to delete (unused kinds, old name after a rename). */
  deleteKeys: string[];
  /** Required secrets that are neither typed nor stored. */
  missing: SecretKind[];
  /** Every required secret as it will be in effect (typed or stored) – for an in-memory test. */
  effective: Partial<Record<SecretKind, string>>;
}

/**
 * Decides what to store and delete when saving: typed values win, otherwise stored values are
 * kept (and moved on rename); secrets no longer used by the auth settings are deleted.
 */
export async function planSecrets(
  config: ConnectionConfig,
  previous: ConnectionConfig | undefined,
  typed: FormSecrets,
  store: SecretStore,
): Promise<SecretPlan> {
  const plan: SecretPlan = { store: {}, deleteKeys: [], missing: [], effective: {} };
  const typedFor = (kind: SecretKind): string | undefined => {
    if (kind === 'password' || kind === 'bearerToken') {
      return typed[kind];
    }
    const header = kind.slice('header:'.length);
    const hit = Object.entries(typed.headers ?? {}).find(([n]) => n.toLowerCase() === header);
    return hit?.[1];
  };
  const renamed = !!previous && previous.name !== config.name;
  for (const kind of requiredSecretKinds(config)) {
    const v = typedFor(kind);
    if (v) {
      plan.store[kind] = v;
      plan.effective[kind] = v;
      continue;
    }
    const existing = previous ? await store.get(secretKey(previous.name, kind)) : undefined;
    if (existing) {
      plan.effective[kind] = existing;
      if (renamed) {
        plan.store[kind] = existing;
      }
    } else {
      plan.missing.push(kind);
    }
  }
  if (previous) {
    const used = new Set(requiredSecretKinds(config));
    for (const kind of secretKinds(previous)) {
      if (renamed || !used.has(kind)) {
        plan.deleteKeys.push(secretKey(previous.name, kind));
      }
    }
  }
  return plan;
}
