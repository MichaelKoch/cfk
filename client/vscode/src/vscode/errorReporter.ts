import * as vscode from 'vscode';
import { OperationCancelledError, toFlinkSqlError } from '../core/errors';
import type { Logger } from '../core/logger';
import { globalRedactor } from '../core/redact';

/**
 * Shows short user-facing messages and writes technical details (redacted) to the output
 * channel. Secrets never appear in either: messages are redacted as well.
 */
export class ErrorReporter {
  constructor(
    private readonly logger: Logger,
    private readonly output: vscode.OutputChannel,
  ) {}

  report(e: unknown, prefix = 'Flink SQL'): void {
    const err = toFlinkSqlError(e);
    if (err instanceof OperationCancelledError) {
      return;
    }
    const message = globalRedactor.redact(`${prefix}: ${err.message}`);
    this.logger.error(`${err.name}: ${err.message}${err.details ? `\n${err.details}` : ''}`);
    void vscode.window.showErrorMessage(message, 'Details').then((choice) => {
      if (choice === 'Details') {
        this.output.show(true);
      }
    });
  }
}
