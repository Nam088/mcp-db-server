import { UserError } from "fastmcp";

/**
 * Statement checks for the free-form read tools (pg_query, mysql_query) on read-only
 * connections.
 *
 * The database's own read-only transaction mode is the primary control: it blocks
 * INSERT/UPDATE/DELETE/DDL whatever the SQL looks like. It does NOT block side effects
 * that are not table writes, such as killing other sessions, writing or reading files
 * on the database host, taking session-level locks, or opening a second, writable
 * connection back to the database (dblink). These checks close that gap. They are a
 * best-effort second layer: an operator who needs a hard guarantee should also connect
 * with a database user that only has read privileges.
 */

export type SqlDialect = "postgres" | "mysql";

/** First keywords a read-only free-form statement may start with. */
const ALLOWED_FIRST_KEYWORDS: Record<SqlDialect, ReadonlySet<string>> = {
  postgres: new Set(["select", "with", "values", "table", "show", "explain"]),
  mysql: new Set(["select", "with", "values", "table", "show", "explain", "describe", "desc"]),
};

/**
 * Functions and clauses refused on read-only connections even inside a SELECT, because
 * a read-only transaction does not stop them.
 */
const DENIED_PATTERNS: Record<SqlDialect, ReadonlyArray<{ pattern: RegExp; label: string }>> = {
  postgres: [
    { pattern: /\bpg_(terminate|cancel)_backend\b/, label: "pg_terminate_backend / pg_cancel_backend" },
    { pattern: /\bpg_(reload_conf|rotate_logfile|promote|switch_wal|create_restore_point)\b/, label: "server administration functions" },
    { pattern: /\bpg_(read_file|read_binary_file|ls_dir|stat_file|ls_logdir|ls_waldir|ls_tmpdir|ls_archive_statusdir)\b/, label: "server file access functions" },
    { pattern: /\bpg_file_(write|unlink|rename|sync)\b/, label: "server file access functions" },
    { pattern: /\blo_(export|import)\b/, label: "lo_export / lo_import" },
    { pattern: /\bdblink\w*\s*\(/, label: "dblink" },
    { pattern: /\bpg_(try_)?advisory_lock(_shared)?\b/, label: "session-level advisory locks" },
    { pattern: /\bpg_logical_emit_message\b/, label: "pg_logical_emit_message" },
    { pattern: /\bu&\s*["']/, label: "Unicode-escaped identifiers or strings" },
  ],
  mysql: [
    { pattern: /\binto\s+(outfile|dumpfile)\b/, label: "INTO OUTFILE / INTO DUMPFILE" },
    { pattern: /\bload_file\s*\(/, label: "LOAD_FILE()" },
    { pattern: /\bget_lock\s*\(/, label: "GET_LOCK()" },
    { pattern: /\bsys_exec\s*\(|\bsys_eval\s*\(/, label: "UDF command execution" },
  ],
};

/**
 * Removes comments and string literals so keyword checks see only SQL code, and drops
 * identifier quotes (keeping their content, since "pg_terminate_backend"(1) is still a
 * call). MySQL executable comments (/*! ... *\/) and optimizer hints (/*+ ... *\/) are
 * kept as code because MySQL runs what is inside them.
 */
export interface NormalizeOptions {
  /** Treat backslash as an escape inside '...' strings. Depends on server settings. */
  backslashEscapes?: boolean;
  /** MySQL only: treat "..." as an identifier (ANSI_QUOTES) instead of a string. */
  ansiQuotes?: boolean;
}

export function normalizeSql(sql: string, dialect: SqlDialect, opts: NormalizeOptions = {}): string {
  const backslashDefault = opts.backslashEscapes ?? dialect === "mysql";
  const ansiQuotes = dialect === "mysql" && opts.ansiQuotes === true;
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Line comments.
    if ((ch === "-" && next === "-") || (dialect === "mysql" && ch === "#")) {
      while (i < n && sql[i] !== "\n") i++;
      out += " ";
      continue;
    }

    // Block comments.
    if (ch === "/" && next === "*") {
      if (dialect === "mysql" && (sql[i + 2] === "!" || sql[i + 2] === "+")) {
        // Executable comment / hint: keep the body as code.
        i += 3;
        while (i < n && /\d/.test(sql[i] ?? "")) i++; // optional version number
        out += " ";
        continue;
      }
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (dialect === "postgres" && sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      out += " ";
      continue;
    }
    if (dialect === "mysql" && ch === "*" && next === "/") {
      // End of a kept executable comment.
      i += 2;
      out += " ";
      continue;
    }

    // Single-quoted strings ('' escape; backslash escape in MySQL and E'' strings).
    if (ch === "'") {
      const backslashEscapes = backslashDefault || (dialect === "postgres" && /(^|[^a-z0-9_])e$/i.test(out));
      i++;
      while (i < n) {
        if (backslashEscapes && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out += " '' ";
      continue;
    }

    // MySQL double-quoted strings (unless ANSI_QUOTES, in which case it is an
    // identifier; treating it as a string only hides it from the deny patterns, which
    // cannot be called through a quoted name in MySQL anyway).
    if (dialect === "mysql" && ch === '"' && !ansiQuotes) {
      i++;
      while (i < n) {
        if (backslashDefault && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out += " '' ";
      continue;
    }

    // Postgres dollar-quoted strings: $$...$$ or $tag$...$tag$.
    if (dialect === "postgres" && ch === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m && !/[A-Za-z0-9_]$/.test(out)) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? n : end + tag.length;
        out += " '' ";
        continue;
      }
    }

    // Quoted identifiers: keep the name, drop the quotes.
    if ((dialect === "postgres" && ch === '"') || (dialect === "mysql" && (ch === "`" || (ch === '"' && ansiQuotes)))) {
      const quote = ch;
      // Keep the opening quote of a Postgres U&"..." identifier so the deny list can see
      // it: its escapes can spell any function name.
      if (dialect === "postgres" && /u&\s*$/.test(out.toLowerCase())) out += '"';
      i++;
      while (i < n) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            out += quote;
            i += 2;
            continue;
          }
          i++;
          break;
        }
        out += sql[i];
        i++;
      }
      continue;
    }

    out += ch;
    i++;
  }
  return out.toLowerCase();
}

/** First keyword of a normalized statement, ignoring leading parentheses. */
function firstKeyword(normalized: string): string {
  const m = /^[\s(;]*([a-z_]+)/.exec(normalized);
  return m?.[1] ?? "";
}

/**
 * Throws a UserError unless the statement is acceptable for a free-form read tool on a
 * read-only connection.
 */
/**
 * Every way the server might tokenize the statement, since quoting rules depend on
 * server settings (standard_conforming_strings, NO_BACKSLASH_ESCAPES, ANSI_QUOTES).
 * A statement must pass under all of them, so a setting cannot be used to make a
 * blocked call look like it sits inside a string literal.
 */
function normalizations(sql: string, dialect: SqlDialect): string[] {
  const variants: NormalizeOptions[] =
    dialect === "mysql"
      ? [
          { backslashEscapes: true, ansiQuotes: false },
          { backslashEscapes: false, ansiQuotes: false },
          { backslashEscapes: true, ansiQuotes: true },
          { backslashEscapes: false, ansiQuotes: true },
        ]
      : [{ backslashEscapes: false }, { backslashEscapes: true }];
  return [...new Set(variants.map((v) => normalizeSql(sql, dialect, v)))];
}

export function assertReadOnlyStatement(sql: string, dialect: SqlDialect, connectionId: string): void {
  for (const normalized of normalizations(sql, dialect)) checkNormalized(normalized, dialect, connectionId);
}

function checkNormalized(normalized: string, dialect: SqlDialect, connectionId: string): void {
  const keyword = firstKeyword(normalized);
  if (!ALLOWED_FIRST_KEYWORDS[dialect].has(keyword)) {
    throw new UserError(
      `Connection "${connectionId}" is in READ_ONLY mode; only ${[...ALLOWED_FIRST_KEYWORDS[dialect]]
        .map((k) => k.toUpperCase())
        .join("/")} statements are allowed here (got "${keyword.toUpperCase() || "?"}").`,
    );
  }
  for (const { pattern, label } of DENIED_PATTERNS[dialect]) {
    if (pattern.test(normalized)) {
      throw new UserError(
        `Connection "${connectionId}" is in READ_ONLY mode; ${label} is blocked because a read-only transaction does not prevent its side effects.`,
      );
    }
  }
}

/**
 * Rejects EXPLAIN input that would execute the statement (EXPLAIN ANALYZE). Used by
 * the Postgres explain tools, which prefix the input with EXPLAIN themselves.
 */
export function assertExplainDoesNotExecute(sql: string): void {
  for (const normalized of normalizations(sql, "postgres")) checkExplain(normalized.trimStart());
}

function checkExplain(normalized: string): void {
  // Legacy syntax: EXPLAIN [ANALYZE] [VERBOSE] statement.
  if (/^(analy[sz]e)\b/.test(normalized) || /^verbose\s+analy[sz]e\b/.test(normalized)) {
    throw new UserError("EXPLAIN ANALYZE executes the statement and is not allowed in this tool.");
  }
  // Option list: EXPLAIN (ANALYZE [true|on|1], ...) statement.
  if (normalized.startsWith("(")) {
    const close = normalized.indexOf(")");
    const options = close === -1 ? normalized : normalized.slice(1, close);
    for (const opt of options.split(",")) {
      const m = /^\s*analy[sz]e\b\s*(\S*)/.exec(opt);
      if (m && !/^(false|off|0)$/.test(m[1] ?? "")) {
        throw new UserError("EXPLAIN ANALYZE executes the statement and is not allowed in this tool.");
      }
    }
  }
}
