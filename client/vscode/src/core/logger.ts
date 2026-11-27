import { globalRedactor, type Redactor } from './redact';

export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface LogSink {
  (level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
}

/** Logger that redacts every message before it reaches the sink (output channel, console …). */
export class RedactingLogger implements Logger {
  constructor(
    private readonly sink: LogSink,
    private readonly redactor: Redactor = globalRedactor,
  ) {}
  debug(m: string): void {
    this.sink('debug', this.redactor.redact(m));
  }
  info(m: string): void {
    this.sink('info', this.redactor.redact(m));
  }
  warn(m: string): void {
    this.sink('warn', this.redactor.redact(m));
  }
  error(m: string): void {
    this.sink('error', this.redactor.redact(m));
  }
}

export const nullLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
