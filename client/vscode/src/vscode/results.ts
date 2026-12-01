import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { SqlBackend } from '../core/backend';
import { capabilityMessage } from '../core/errors';
import { shortTypeLabel } from '../core/flinkTypes';
import type { ResultStream } from '../core/resultStream';
import { BACKEND_LABELS, type SqlOperation } from '../core/types';
import type { ResultPhase, ResultViewState } from '../core/webviewProtocol';

const MAX_HISTORY = 20;
const MAX_LOG = 200;

/** One executed statement with its status and (bounded) result buffer. */
export class ResultRecord {
  readonly id = randomUUID().slice(0, 8);
  readonly startedAt = Date.now();
  finishedAt?: number;
  phase: ResultPhase = 'submitting';
  operationState = '';
  detail?: string;
  error?: string;
  op?: SqlOperation;
  stream?: ResultStream;
  page = 0;
  /** Aborts waiting for the operation (progress cancel, explicit cancel). */
  readonly abort = new AbortController();
  readonly log: string[] = [];
  private unsubscribe?: () => void;

  constructor(
    readonly statement: string,
    readonly connectionName: string,
    readonly backend: SqlBackend,
    readonly isExplain: boolean,
    private readonly changed: (r: ResultRecord) => void,
  ) {}

  get backendLabel(): string {
    return BACKEND_LABELS[this.backend.type];
  }

  addLog(line: string): void {
    const ts = new Date().toLocaleTimeString();
    this.log.push(`[${ts}] ${line}`);
    if (this.log.length > MAX_LOG) {
      this.log.splice(0, this.log.length - MAX_LOG);
    }
    this.changed(this);
  }

  set(update: Partial<Pick<ResultRecord, 'phase' | 'operationState' | 'detail' | 'error' | 'finishedAt'>>): void {
    Object.assign(this, update);
    this.changed(this);
  }

  attachStream(stream: ResultStream): void {
    this.stream = stream;
    this.unsubscribe = stream.onChange(() => {
      const s = stream.snapshot();
      if (this.phase !== 'cancelled' && this.phase !== 'failed') {
        this.phase = s.phase === 'complete' ? 'complete' : s.phase === 'error' ? 'failed' : s.phase === 'stopped' ? 'stopped' : s.phase;
        if (s.error) {
          this.error = s.error;
        }
        if ((s.phase === 'complete' || s.phase === 'error') && !this.finishedAt) {
          this.finishedAt = Date.now();
        }
      }
      this.changed(this);
    });
    stream.start();
  }

  get isActive(): boolean {
    return ['submitting', 'pending', 'running', 'fetching', 'paused'].includes(this.phase);
  }

  async dispose(): Promise<void> {
    this.abort.abort();
    this.unsubscribe?.();
    await this.stream?.stop();
  }
}

/** Keeps recent results; one is selected and shown in the results view. */
export class ResultsService implements vscode.Disposable {
  private readonly records: ResultRecord[] = [];
  private selectedId?: string;
  private readonly emitter = new vscode.EventEmitter<ResultRecord | undefined>();
  readonly onDidChange = this.emitter.event;
  pageSize = 100;

  constructor(private maxRowsSetting: () => number) {}

  create(statement: string, connectionName: string, backend: SqlBackend, isExplain: boolean): ResultRecord {
    const r = new ResultRecord(statement, connectionName, backend, isExplain, (rec) => this.emitter.fire(rec));
    this.records.unshift(r);
    while (this.records.length > MAX_HISTORY) {
      const old = this.records.pop()!;
      void old.dispose();
    }
    this.selectedId = r.id;
    this.emitter.fire(r);
    return r;
  }

  get(id: string): ResultRecord | undefined {
    return this.records.find((r) => r.id === id);
  }

  all(): readonly ResultRecord[] {
    return this.records;
  }

  selected(): ResultRecord | undefined {
    return (this.selectedId && this.get(this.selectedId)) || this.records[0];
  }

  select(id: string): void {
    if (this.get(id)) {
      this.selectedId = id;
      this.emitter.fire(this.get(id));
    }
  }

  active(): ResultRecord[] {
    return this.records.filter((r) => r.isActive);
  }

  get maxRows(): number {
    return this.maxRowsSetting();
  }

  set maxRows(v: number) {
    this.maxRowsSetting = () => v;
  }

  /** View state of a record (default: the selected one): only the visible page is serialised. */
  viewState(record?: ResultRecord): ResultViewState | undefined {
    const r = record ?? this.selected();
    if (!r) {
      return undefined;
    }
    const snap = r.stream?.snapshot();
    const rowCount = snap?.rowCount ?? 0;
    const pages = Math.max(1, Math.ceil(rowCount / this.pageSize));
    r.page = Math.min(r.page, pages - 1);
    const rows = r.stream?.slice(r.page * this.pageSize, this.pageSize) ?? [];
    const caps = r.backend.capabilities();
    // Explicit cancel stays possible while the operation may still run on the server
    // (incl. paused/stopped fetching and detached jobs).
    const finished = r.phase === 'complete' || r.phase === 'failed' || r.phase === 'cancelled';
    return {
      type: 'state',
      id: r.id,
      statement: r.statement,
      connection: r.connectionName,
      backend: r.backendLabel,
      phase: r.phase,
      operationState: r.operationState,
      detail: r.detail,
      error: r.error,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      columns: (snap?.columns ?? []).map((c) => ({ name: c.name, type: c.type.display, shortType: shortTypeLabel(c.type) })),
      rows: rows.map((row) => ({ kind: row.kind, values: row.values.map(cellToString) })),
      page: r.page,
      pageSize: this.pageSize,
      rowCount,
      totalReceived: snap?.totalReceived ?? 0,
      dropped: snap?.dropped ?? 0,
      limit: this.maxRows,
      hasMore: snap?.hasMore ?? false,
      limitReached: snap?.limitReached ?? false,
      changelog: snap?.changelog ?? false,
      rolling: r.stream?.isRolling ?? false,
      hasRows: snap?.hasRows ?? true,
      canCancel: caps.cancelOperation && !!r.op && !finished,
      cancelReason: caps.cancelOperation ? undefined : capabilityMessage('cancelOperation'),
      isExplain: r.isExplain,
      history: this.records.map((h) => ({ id: h.id, label: historyLabel(h) })),
      log: r.log,
    };
  }

  dispose(): void {
    for (const r of this.records) {
      void r.dispose();
    }
    this.emitter.dispose();
  }
}

function historyLabel(r: ResultRecord): string {
  const t = new Date(r.startedAt).toLocaleTimeString();
  const s = r.statement.replace(/\s+/g, ' ').slice(0, 60);
  return `${t} · ${r.connectionName} · ${s}`;
}

/** Cells are rendered as text only; complex values as JSON. */
export function cellToString(v: unknown): string {
  if (v === null || v === undefined) {
    return 'NULL';
  }
  if (typeof v === 'object') {
    return JSON.stringify(v);
  }
  const s = String(v);
  return s.length > 10000 ? s.slice(0, 10000) + '…' : s;
}
