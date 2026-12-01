import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { toCsv, toJson } from '../core/export';
import type { Logger } from '../core/logger';
import { parseWebviewMessage, type WebviewToExtension } from '../core/webviewProtocol';
import type { ResultRecord, ResultsService } from './results';

export const RESULTS_VIEW_ID = 'flinkSql.results';

/**
 * Results webview in the bottom panel. Strict CSP with nonce, no network access, local
 * resources only from media/; all messages are validated; only the visible page is sent.
 */
export class ResultsViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private pending?: ReturnType<typeof setTimeout>;
  private readonly subs: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly results: ResultsService,
    private readonly logger: Logger,
    private readonly onCancel: (id: string) => void,
  ) {
    this.subs.push(results.onDidChange(() => this.scheduleUpdate()));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    this.subs.push(
      view.webview.onDidReceiveMessage((raw: unknown) => this.onMessage(raw)),
      view.onDidChangeVisibility(() => view.visible && this.scheduleUpdate(0)),
      view.onDidDispose(() => (this.view = undefined)),
    );
  }

  async reveal(): Promise<void> {
    if (this.view) {
      this.view.show(true);
    } else {
      await vscode.commands.executeCommand(`${RESULTS_VIEW_ID}.focus`);
    }
  }

  /** Throttles updates so fast streams cannot flood the webview. */
  private scheduleUpdate(delay = 150): void {
    if (!this.view?.visible || this.pending) {
      return;
    }
    this.pending = setTimeout(() => {
      this.pending = undefined;
      this.post();
    }, delay);
  }

  private post(): void {
    const state = this.results.viewState() ?? {
      type: 'empty' as const,
      message: 'Noch keine Ergebnisse. Führe ein Statement mit „Flink SQL: Execute Statement“ (Strg+Enter) aus.',
    };
    void this.view?.webview.postMessage(state);
  }

  private onMessage(raw: unknown): void {
    const msg = parseWebviewMessage(raw);
    if (!msg) {
      this.logger.warn('Ungültige Nachricht aus der Ergebnis-Webview ignoriert.');
      return;
    }
    void this.handle(msg);
  }

  private async handle(msg: WebviewToExtension): Promise<void> {
    if (msg.type === 'selectResult') {
      this.results.select(msg.id);
    } else {
      await handleResultMessage(msg, this.results.selected(), this.results, this.onCancel);
    }
    this.post();
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    return resultsHtml(webview, media, 'Flink SQL Ergebnisse', 'results');
  }

  dispose(): void {
    if (this.pending) {
      clearTimeout(this.pending);
    }
    for (const s of this.subs) {
      s.dispose();
    }
  }
}

/**
 * Handles a result-related webview message for one record (shared by the results panel and
 * query panels). `selectResult` and `run` are view-specific and ignored here.
 */
export async function handleResultMessage(
  msg: WebviewToExtension,
  r: ResultRecord | undefined,
  results: ResultsService,
  onCancel: (id: string) => void,
): Promise<void> {
  switch (msg.type) {
    case 'page':
      if (r) {
        r.page = msg.page;
      }
      break;
    case 'pageSize':
      results.pageSize = msg.size;
      break;
    case 'setLimit':
      results.maxRows = msg.limit;
      await vscode.workspace.getConfiguration('flinkSql').update('results.maxRows', msg.limit, vscode.ConfigurationTarget.Global);
      break;
    case 'loadMore':
      r?.stream?.loadMore();
      break;
    case 'pause':
      await r?.stream?.pause();
      break;
    case 'resume':
      r?.stream?.start();
      break;
    case 'cancel':
      if (r) {
        onCancel(r.id);
      }
      break;
    case 'export':
      if (r) {
        await exportResult(r, msg.format);
      }
      break;
    default:
      break;
  }
}

/** Export runs in the extension from its own buffer; the webview never supplies data. */
export async function exportResult(r: ResultRecord, format: 'csv' | 'json'): Promise<void> {
  const snap = r.stream?.snapshot();
  if (!snap || !r.stream) {
    void vscode.window.showWarningMessage('Keine Ergebnisse zum Exportieren.');
    return;
  }
  const uri = await vscode.window.showSaveDialog({
    filters: format === 'csv' ? { CSV: ['csv'] } : { JSON: ['json'] },
    defaultUri: vscode.Uri.file(`flink-result-${r.id}.${format}`),
  });
  if (!uri) {
    return;
  }
  const rows = r.stream.allRows();
  const text = format === 'csv' ? toCsv(snap.columns, rows, snap.changelog) : toJson(snap.columns, rows, snap.changelog);
  await vscode.workspace.fs.writeFile(uri, Buffer.from(text, 'utf8'));
  void vscode.window.showInformationMessage(`${rows.length} Zeilen exportiert: ${uri.fsPath}`);
}

/** Webview HTML for results.js. Strict CSP with nonce, no network access, local resources only. */
export function resultsHtml(webview: vscode.Webview, media: vscode.Uri, title: string, mode: 'results' | 'query'): string {
  const nonce = randomBytes(16).toString('base64');
  const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'results.css'));
  const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'results.js'));
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
    `img-src ${webview.cspSource} data:`,
    `script-src 'nonce-${nonce}'`,
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
  const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  return `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css.toString()}">
<title>${esc(title)}</title>
</head>
<body data-mode="${mode}">
<div id="app" aria-live="polite"></div>
<script nonce="${nonce}" src="${js.toString()}"></script>
</body>
</html>`;
}
