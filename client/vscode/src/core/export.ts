import type { ResultColumn, ResultRow } from './types';

function cellText(v: unknown): string {
  if (v === null || v === undefined) {
    return '';
  }
  if (typeof v === 'object') {
    return JSON.stringify(v);
  }
  return String(v);
}

/** Protects against formula injection when CSV files are opened in spreadsheets. */
function neutraliseFormula(s: string): string {
  if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)) {
    return `'${s}`;
  }
  return s;
}

function csvField(s: string): string {
  return /[",\r\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** RFC 4180 CSV; the row kind column is included for changelog results. */
export function toCsv(columns: ResultColumn[], rows: readonly ResultRow[], includeRowKind: boolean): string {
  const header = [...(includeRowKind ? ['row_kind'] : []), ...columns.map((c) => c.name)];
  const lines = [header.map((h) => csvField(neutraliseFormula(h))).join(',')];
  for (const r of rows) {
    // Row kinds (+I, -U, +U, -D) are fixed tokens, not user data: no formula protection.
    const cells = [...(includeRowKind ? [r.kind] : []), ...r.values.map((v) => neutraliseFormula(cellText(v)))];
    lines.push(cells.map(csvField).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

/** JSON export: schema plus rows as objects keyed by column name. */
export function toJson(columns: ResultColumn[], rows: readonly ResultRow[], includeRowKind: boolean): string {
  const data = rows.map((r) => {
    const o: Record<string, unknown> = {};
    if (includeRowKind) {
      o.$rowKind = r.kind;
    }
    columns.forEach((c, i) => {
      o[c.name] = r.values[i] ?? null;
    });
    return o;
  });
  return JSON.stringify({ columns: columns.map((c) => ({ name: c.name, type: c.type.display })), rows: data }, null, 2) + '\n';
}
