// SQL text helpers: statement splitting that respects strings, identifiers and comments.

export interface StatementRange {
  /** Offsets into the source text; `end` excludes the terminating semicolon. */
  start: number;
  end: number;
  text: string;
}

/** Splits SQL into statements at top-level semicolons. Empty statements are dropped. */
export function splitStatements(sql: string): StatementRange[] {
  const out: StatementRange[] = [];
  let start = 0;
  let i = 0;
  const n = sql.length;
  const push = (end: number): void => {
    const raw = sql.slice(start, end);
    const text = raw.trim();
    if (text && !isOnlyComments(text)) {
      const lead = raw.length - raw.trimStart().length;
      out.push({ start: start + lead, end, text });
    }
  };
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === '-' && next === '-') {
      const nl = sql.indexOf('\n', i);
      i = nl === -1 ? n : nl + 1;
    } else if (c === '/' && next === '*') {
      const endC = sql.indexOf('*/', i + 2);
      i = endC === -1 ? n : endC + 2;
    } else if (c === "'" || c === '"' || c === '`') {
      i++;
      while (i < n) {
        if (sql[i] === c) {
          if (sql[i + 1] === c) {
            i += 2; // escaped quote by doubling
            continue;
          }
          break;
        }
        if (c !== '`' && sql[i] === '\\' && c === '"') {
          i++;
        }
        i++;
      }
      i++;
    } else if (c === ';') {
      push(i);
      start = i + 1;
      i++;
    } else {
      i++;
    }
  }
  push(n);
  return out;
}

function isOnlyComments(text: string): boolean {
  return text.replace(/--[^\n]*(\n|$)/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim() === '';
}

/**
 * Statement around a cursor offset. A cursor directly after a semicolon or in trailing
 * whitespace belongs to the preceding statement.
 */
export function statementAt(sql: string, offset: number): StatementRange | undefined {
  const all = splitStatements(sql);
  if (!all.length) {
    return undefined;
  }
  let best: StatementRange | undefined;
  for (const s of all) {
    if (offset >= s.start && offset <= s.end + 1) {
      return s;
    }
    if (s.start <= offset) {
      best = s;
    }
  }
  return best ?? all[0];
}

/** First keyword(s) of a statement, upper case, comments removed (e.g. "SELECT", "EXPLAIN"). */
export function leadingKeyword(sql: string): string {
  const cleaned = sql.replace(/--[^\n]*(\n|$)/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').trim();
  const m = /^[A-Za-z]+/.exec(cleaned);
  return m ? m[0].toUpperCase() : '';
}

/** Quotes an identifier with backticks for Flink SQL. */
export function quoteIdent(name: string): string {
  return '`' + name.replace(/`/g, '``') + '`';
}

/** Preview query for a catalog table: `SELECT * FROM `c`.`d`.`t` LIMIT n;`. */
export function selectTableSql(t: { catalog: string; database: string; table: string }, limit = 100): string {
  return `SELECT *\nFROM ${quoteIdent(t.catalog)}.${quoteIdent(t.database)}.${quoteIdent(t.table)}\nLIMIT ${limit};\n`;
}
