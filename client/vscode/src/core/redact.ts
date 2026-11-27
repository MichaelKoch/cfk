// Redaction of secrets in anything that may end up in logs, error messages or webviews.

export const REDACTED = '***';

/** Header names whose values are always secret (lower case). */
const ALWAYS_SECRET_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
]);

const PATTERNS: [RegExp, string][] = [
  // Authorization header values in free text
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{4,}/gi, `$1 ${REDACTED}`],
  // key=value / key: value pairs with secret-looking keys
  [
    /\b(password|passwd|pwd|secret|token|api[-_]?key|access[-_]?key|client[-_]?secret|sasl\.jaas\.config|basic\.auth\.user\.info)(["']?\s*[:=]\s*["']?)([^"'\s,;}&]+)/gi,
    `$1$2${REDACTED}`,
  ],
  // username="x" password="y" inside JAAS strings
  [/(password\s*=\s*\\?")([^"\\]*)(\\?")/gi, `$1${REDACTED}$3`],
  // user:password@host in URLs
  [/(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, `$1$2:${REDACTED}@`],
];

/**
 * Redacts known secret values and secret-looking patterns. Secret values are registered at
 * runtime (when read from SecretStorage) so they are removed even where no pattern matches.
 */
export class Redactor {
  private readonly values = new Set<string>();
  private readonly secretHeaders = new Set<string>(ALWAYS_SECRET_HEADERS);

  addSecret(value: string | undefined): void {
    // Very short values would redact unrelated text; they are still never logged by design.
    if (value && value.length >= 4) {
      this.values.add(value);
      // Base64 of user:password for Basic auth is registered by the auth layer separately.
    }
  }

  addSecretHeader(name: string): void {
    this.secretHeaders.add(name.toLowerCase());
  }

  isSecretHeader(name: string): boolean {
    return this.secretHeaders.has(name.toLowerCase());
  }

  redact(text: string): string {
    let out = text;
    // Longest first, so a secret containing another secret is fully removed.
    for (const v of [...this.values].sort((a, b) => b.length - a.length)) {
      out = out.split(v).join(REDACTED);
    }
    for (const [re, rep] of PATTERNS) {
      out = out.replace(re, rep);
    }
    return out;
  }

  redactHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined) {
        continue;
      }
      const value = Array.isArray(v) ? v.join(', ') : v;
      out[k] = this.isSecretHeader(k) ? REDACTED : this.redact(value);
    }
    return out;
  }

  /** Redacts user info and secret-looking query parameters of a URL. */
  redactUrl(url: string): string {
    try {
      const u = new URL(url);
      if (u.password) {
        u.password = REDACTED;
      }
      for (const key of [...u.searchParams.keys()]) {
        if (/token|key|secret|password|signature/i.test(key)) {
          u.searchParams.set(key, REDACTED);
        }
      }
      return this.redact(u.toString());
    } catch {
      return this.redact(url);
    }
  }
}

/** Process-wide default redactor; the extension registers every secret it reads here. */
export const globalRedactor = new Redactor();
