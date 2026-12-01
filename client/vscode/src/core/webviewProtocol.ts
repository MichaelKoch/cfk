// Messages between the results webview and the extension. Everything from the webview is
// untrusted and validated here; the extension never sends secrets or URLs with credentials.

import type { RowKind } from './types';

export type WebviewToExtension =
  | { type: 'ready' }
  | { type: 'page'; page: number }
  | { type: 'pageSize'; size: number }
  | { type: 'selectResult'; id: string }
  | { type: 'loadMore' }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'cancel' }
  | { type: 'export'; format: 'csv' | 'json' }
  | { type: 'setLimit'; limit: number }
  /** Query panel only: run the SQL typed in the panel's editor. */
  | { type: 'run'; sql: string };

export const PAGE_SIZES = [50, 100, 250, 500] as const;
export const LIMITS = [100, 500, 1000, 5000, 10000] as const;
export const MAX_QUERY_LENGTH = 200_000;

const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** Returns the validated message or undefined (unknown types, wrong fields, extra junk ignored). */
export function parseWebviewMessage(raw: unknown): WebviewToExtension | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const m = raw as Record<string, unknown>;
  switch (m.type) {
    case 'ready':
    case 'loadMore':
    case 'pause':
    case 'resume':
    case 'cancel':
      return { type: m.type };
    case 'page':
      return isInt(m.page, 0, 1_000_000) ? { type: 'page', page: m.page } : undefined;
    case 'pageSize':
      return (PAGE_SIZES as readonly number[]).includes(m.size as number) ? { type: 'pageSize', size: m.size as number } : undefined;
    case 'setLimit':
      return (LIMITS as readonly number[]).includes(m.limit as number) ? { type: 'setLimit', limit: m.limit as number } : undefined;
    case 'selectResult':
      return typeof m.id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(m.id) ? { type: 'selectResult', id: m.id } : undefined;
    case 'run':
      return typeof m.sql === 'string' && m.sql.trim().length > 0 && m.sql.length <= MAX_QUERY_LENGTH ? { type: 'run', sql: m.sql } : undefined;
    case 'export':
      return m.format === 'csv' || m.format === 'json' ? { type: 'export', format: m.format } : undefined;
    default:
      return undefined;
  }
}

export type ResultPhase = 'submitting' | 'pending' | 'running' | 'fetching' | 'paused' | 'complete' | 'detached' | 'failed' | 'cancelled' | 'stopped';

/** Extension -> webview: full view state of the selected result (only the visible page). */
export interface ResultViewState {
  type: 'state';
  id: string;
  statement: string;
  connection: string;
  backend: string;
  phase: ResultPhase;
  operationState: string;
  detail?: string;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  columns: { name: string; type: string; shortType: string }[];
  rows: { kind: RowKind; values: string[] }[];
  page: number;
  pageSize: number;
  rowCount: number;
  totalReceived: number;
  dropped: number;
  limit: number;
  hasMore: boolean;
  limitReached: boolean;
  changelog: boolean;
  rolling: boolean;
  hasRows: boolean;
  canCancel: boolean;
  cancelReason?: string;
  isExplain: boolean;
  history: { id: string; label: string }[];
  log: string[];
}

export interface EmptyViewState {
  type: 'empty';
  message: string;
}
