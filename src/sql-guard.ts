import pkg from "node-sql-parser";
import type { DbType } from "./types.js";
const { Parser } = pkg;

const ALLOWED_TYPES = new Set([
  "select",
  "show",
  "desc",
  "describe",
  "explain",
]);

const MULTI_STATEMENT_RE = /;\s*\S/;
// Always-blocked file I/O: these parse as a normal "select"/write statement but read
// or write arbitrary files on the DB host (SELECT ... INTO OUTFILE/DUMPFILE, load_file(),
// LOAD DATA INFILE), so the statement-type allowlist alone would let them through.
const FILE_IO_RE = /\b(INTO\s+(OUT|DUMP)FILE|LOAD_FILE|LOAD\s+DATA)\b/i;
// MySQL read-only file I/O guard operates directly on raw SQL text without depending on
// the lexer, so numeric/comment/quote edge cases (e.g. `1e5INTO OUTFILE`) cannot hide these keywords.
const MYSQL_RO_FILE_IO_RE =
  /\b(?:(OUTFILE|DUMPFILE|LOAD_FILE)|LOAD(?:\s|\/\*[\s\S]*?\*\/|--[\x00-\x20\x7f][^\n]*\n|#[^\n]*\n)+(DATA|XML))\b/i;

function findMysqlReadOnlyFileIoKeyword(sql: string): string | null {
  const match = MYSQL_RO_FILE_IO_RE.exec(sql);
  if (!match) return null;
  if (match[1]) return match[1].toUpperCase();
  return `LOAD ${match[2].toUpperCase()}`;
}

const DANGEROUS_TYPES = new Set(["drop", "truncate"]);

const PG_SYNTAX_ERR = "看不懂这种写法，未执行";
const MYSQL_SYNTAX_ERR = "Could not parse SQL. Only SELECT, SHOW, DESCRIBE, EXPLAIN are allowed.";

const QUERY_STARTERS = new Set(["SELECT", "WITH", "VALUES", "TABLE"]);
const PG_PLAIN_EXPLAIN_STARTERS = new Set(["SELECT", "WITH", "VALUES", "TABLE", "INSERT", "UPDATE", "DELETE"]);
const MYSQL_PLAIN_EXPLAIN_STARTERS = new Set([
  "SELECT",
  "WITH",
  "VALUES",
  "TABLE",
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
]);

const PG_EXPLAIN_BOOL_OPTIONS = new Set([
  "ANALYZE",
  "ANALYSE",
  "VERBOSE",
  "COSTS",
  "SETTINGS",
  "GENERIC_PLAN",
  "BUFFERS",
  "WAL",
  "TIMING",
  "SUMMARY",
  "MEMORY",
]);
const PG_EXPLAIN_FORMATS = new Set(["TEXT", "XML", "JSON", "YAML"]);
const PG_EXPLAIN_SERIALIZE = new Set(["NONE", "TEXT", "BINARY"]);
const MYSQL_EXPLAIN_FORMATS = new Set(["TRADITIONAL", "JSON", "TREE"]);
const CH_EXPLAIN_KINDS = new Set(["AST", "SYNTAX", "PLAN", "PIPELINE", "ESTIMATE"]);
const CH_EXPLAIN_STARTERS = new Set(["SELECT", "WITH"]);

const BLOCKED_STATEMENT_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "MERGE",
  "DROP",
  "TRUNCATE",
  "ALTER",
  "CREATE",
  "RENAME",
  "SET",
  "RESET",
  "GRANT",
  "REVOKE",
  "CALL",
  "DO",
  "COPY",
  "VACUUM",
  "ANALYZE",
  "CLUSTER",
  "REINDEX",
  "REFRESH",
  "LOCK",
  "UNLOCK",
  "KILL",
  "FLUSH",
  "PURGE",
  "LOAD",
  "IMPORT",
  "PREPARE",
  "EXECUTE",
  "DEALLOCATE",
  "BEGIN",
  "START",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "USE",
  "XA",
  "SHUTDOWN",
  "RESTART",
  "INSTALL",
  "UNINSTALL",
  "OPTIMIZE",
  "REPAIR",
  "CLONE",
  "CHECKSUM",
  "BINLOG",
  "HANDLER",
  "LISTEN",
  "UNLISTEN",
  "NOTIFY",
  "DISCARD",
  "CHECKPOINT",
  "SYSTEM",
  "ATTACH",
  "DETACH",
  "EXCHANGE",
  "MOVE",
  "BACKUP",
  "RESTORE",
  "UNDROP",
]);

type ValidationResult = { ok: true } | { ok: false; reason: string };

type Token = {
  kind: "word" | "quoted_ident" | "string" | "number" | "punct";
  value: string;
};

type ScanResult =
  | { ok: true; tokens: Token[]; nonLiteralText: string }
  | { ok: false; reason: string };

function isAsciiIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isIdentStart(ch: string, dialect: "postgres" | "mysql" | "clickhouse"): boolean {
  if (isAsciiIdentStart(ch)) return true;
  if (dialect === "postgres") {
    return ch.charCodeAt(0) >= 0x80;
  }
  if (dialect === "mysql") {
    return ch === "$" || ch.charCodeAt(0) >= 0x80;
  }
  return ch === "$";
}

function isIdentPart(ch: string, dialect: "postgres" | "mysql" | "clickhouse"): boolean {
  return isIdentStart(ch, dialect) || isDigit(ch) || ch === "$";
}

function isAsciiWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";
}

function isClickHouseWhitespace(ch: string): boolean {
  if (isAsciiWhitespace(ch)) return true;
  const code = ch.charCodeAt(0);
  return (
    code === 0x00a0 ||
    code === 0x1680 ||
    code === 0x180e ||
    (code >= 0x2000 && code <= 0x200d) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x2060 ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function isWhitespace(ch: string, dialect: "postgres" | "mysql" | "clickhouse"): boolean {
  return dialect === "clickhouse" ? isClickHouseWhitespace(ch) : isAsciiWhitespace(ch);
}

function isMysqlDashCommentFollower(code: number): boolean {
  return code <= 0x20 || code === 0x7f;
}

function isPgDollarTagStart(ch: string): boolean {
  return isAsciiIdentStart(ch) || ch.charCodeAt(0) >= 0x80;
}

function isPgDollarTagPart(ch: string): boolean {
  return isPgDollarTagStart(ch) || isDigit(ch);
}

function matchPgDollarTag(sql: string, pos: number): string | null {
  if (sql[pos] !== "$") return null;
  let j = pos + 1;
  if (j < sql.length && sql[j] === "$") {
    return "$$";
  }
  if (j < sql.length && isPgDollarTagStart(sql[j])) {
    j += 1;
    while (j < sql.length && isPgDollarTagPart(sql[j])) {
      j += 1;
    }
    if (j < sql.length && sql[j] === "$") {
      return sql.slice(pos, j + 1);
    }
  }
  return null;
}

function isHexDigit(ch: string): boolean {
  return (
    (ch >= "0" && ch <= "9") ||
    (ch >= "a" && ch <= "f") ||
    (ch >= "A" && ch <= "F")
  );
}

function decodePgUnicodeIdent(raw: string, escapeChar: string): string | null {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    if (raw[i] !== escapeChar) {
      out += raw[i];
      i += 1;
      continue;
    }
    if (i + 1 < raw.length && raw[i + 1] === escapeChar) {
      out += escapeChar;
      i += 2;
      continue;
    }
    if (i + 1 < raw.length && raw[i + 1] === "+") {
      if (i + 8 > raw.length) return null;
      const hex = raw.slice(i + 2, i + 8);
      for (let k = 0; k < 6; k++) {
        if (!isHexDigit(hex[k])) return null;
      }
      const cp = parseInt(hex, 16);
      if (cp === 0 || cp > 0x10ffff) return null;
      out += String.fromCodePoint(cp);
      i += 8;
      continue;
    }
    if (i + 5 > raw.length) return null;
    const hex = raw.slice(i + 1, i + 5);
    for (let k = 0; k < 4; k++) {
      if (!isHexDigit(hex[k])) return null;
    }
    const cp = parseInt(hex, 16);
    if (cp === 0) return null;
    out += String.fromCodePoint(cp);
    i += 5;
  }
  return out;
}

function skipPgTrivia(sql: string, pos: number): number | null {
  let i = pos;
  const len = sql.length;
  while (i < len) {
    const ch = sql[i];
    if (isAsciiWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n" && sql[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth !== 0) return null;
      continue;
    }
    break;
  }
  return i;
}

function scanSql(sql: string, dialect: "postgres" | "mysql" | "clickhouse"): ScanResult {
  const syntaxErr = dialect === "postgres" ? PG_SYNTAX_ERR : MYSQL_SYNTAX_ERR;
  const tokens: Token[] = [];
  const nonLiteralParts: string[] = [];
  let seenSemicolon = false;
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];

    // Whitespace
    if (isWhitespace(ch, dialect)) {
      i += 1;
      continue;
    }

    // Line comment: --
    // PostgreSQL: always starts comment, ends at \n or \r.
    // MySQL: requires ASCII whitespace/control char or EOF after --, ends only at \n.
    // ClickHouse: always starts comment, ends only at \n.
    if (
      ch === "-" &&
      sql[i + 1] === "-" &&
      (dialect !== "mysql" || i + 2 >= len || isMysqlDashCommentFollower(sql.charCodeAt(i + 2)))
    ) {
      i += 2;
      if (dialect === "postgres") {
        while (i < len && sql[i] !== "\n" && sql[i] !== "\r") i += 1;
      } else {
        while (i < len && sql[i] !== "\n") i += 1;
      }
      continue;
    }

    // MySQL # line comment (ends only at \n)
    if (dialect === "mysql" && ch === "#") {
      i += 1;
      while (i < len && sql[i] !== "\n") i += 1;
      continue;
    }

    // ClickHouse #! and '# ' line comments (ends only at \n; trailing # also becomes '# ' before FORMAT)
    if (
      dialect === "clickhouse" &&
      ch === "#" &&
      (i + 1 >= len || sql[i + 1] === "!" || sql[i + 1] === " ")
    ) {
      i += 1;
      while (i < len && sql[i] !== "\n") i += 1;
      continue;
    }

    // Block comment: /* ... */
    if (ch === "/" && sql[i + 1] === "*") {
      // Block MySQL executable/versioned comments (/*! ... */) while allowing optimizer hints (/*+ ... */)
      if (dialect === "mysql" && sql[i + 2] === "!") {
        return {
          ok: false,
          reason: "Executable comments (/*! ... */) are not allowed in read-only mode.",
        };
      }
      i += 2;
      let depth = 1;
      const supportsNested = dialect === "postgres" || dialect === "clickhouse";
      while (i < len && depth > 0) {
        if (supportsNested && sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth !== 0) {
        return { ok: false, reason: syntaxErr };
      }
      continue;
    }

    // Any non-whitespace/non-comment token after ';' means multi-statement SQL
    if (seenSemicolon) {
      return { ok: false, reason: "Multi-statement SQL is not allowed" };
    }

    // Semicolon
    if (ch === ";") {
      seenSemicolon = true;
      i += 1;
      continue;
    }

    // PostgreSQL dollar-quoted string: $$...$$ or $tag$...$tag$
    if (dialect === "postgres" && ch === "$") {
      const tag = matchPgDollarTag(sql, i);
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        if (end === -1) {
          return { ok: false, reason: syntaxErr };
        }
        tokens.push({ kind: "string", value: "" });
        nonLiteralParts.push("''");
        i = end + tag.length;
        continue;
      }
    }

    // ClickHouse heredoc raw string: $$...$$ or $tag$...$tag$
    if (dialect === "clickhouse" && ch === "$") {
      const secondDollar = sql.indexOf("$", i + 1);
      if (secondDollar !== -1) {
        const tag = sql.slice(i, secondDollar + 1);
        const end = sql.indexOf(tag, secondDollar + 1);
        if (end !== -1) {
          tokens.push({ kind: "string", value: "" });
          nonLiteralParts.push("''");
          i = end + tag.length;
          continue;
        }
        if (secondDollar === i + 1) {
          return { ok: false, reason: syntaxErr };
        }
      }
    }

    // PostgreSQL Unicode escape identifier: U&"..." [UESCAPE 'c']
    if (dialect === "postgres" && (ch === "U" || ch === "u") && sql[i + 1] === "&" && sql[i + 2] === '"') {
      i += 3;
      let closed = false;
      let rawVal = "";
      while (i < len) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            rawVal += '"';
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        rawVal += sql[i];
        i += 1;
      }
      if (!closed) return { ok: false, reason: syntaxErr };

      let escapeChar = "\\";
      const afterIdent = skipPgTrivia(sql, i);
      if (afterIdent === null) return { ok: false, reason: syntaxErr };
      if (afterIdent < len && isIdentStart(sql[afterIdent], "postgres")) {
        let wordEnd = afterIdent + 1;
        while (wordEnd < len && isIdentPart(sql[wordEnd], "postgres")) wordEnd += 1;
        if (sql.slice(afterIdent, wordEnd).toUpperCase() === "UESCAPE") {
          const escStrPos = skipPgTrivia(sql, wordEnd);
          if (escStrPos === null || escStrPos >= len || sql[escStrPos] !== "'") {
            return { ok: false, reason: syntaxErr };
          }
          let k = escStrPos + 1;
          let escClosed = false;
          let escVal = "";
          while (k < len) {
            if (sql[k] === "'") {
              if (sql[k + 1] === "'") {
                escVal += "'";
                k += 2;
                continue;
              }
              k += 1;
              escClosed = true;
              break;
            }
            escVal += sql[k];
            k += 1;
          }
          if (!escClosed || escVal.length !== 1) {
            return { ok: false, reason: syntaxErr };
          }
          escapeChar = escVal;
          i = k;
        }
      }

      const decoded = decodePgUnicodeIdent(rawVal, escapeChar);
      if (decoded === null) return { ok: false, reason: syntaxErr };
      tokens.push({ kind: "quoted_ident", value: decoded });
      nonLiteralParts.push(`"${decoded}"`);
      continue;
    }

    // PostgreSQL escape string literal: E'...' or e'...'
    if (dialect === "postgres" && (ch === "E" || ch === "e") && sql[i + 1] === "'") {
      i += 2;
      let closed = false;
      while (i < len) {
        if (sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return { ok: false, reason: syntaxErr };
      tokens.push({ kind: "string", value: "" });
      nonLiteralParts.push("''");
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      i += 1;
      let closed = false;
      while (i < len) {
        if ((dialect === "mysql" || dialect === "clickhouse") && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return { ok: false, reason: syntaxErr };
      tokens.push({ kind: "string", value: "" });
      nonLiteralParts.push("''");
      continue;
    }

    // Double-quoted identifier (PG/ClickHouse) or string/identifier (MySQL)
    if (ch === '"') {
      i += 1;
      let closed = false;
      let val = "";
      while (i < len) {
        if ((dialect === "mysql" || dialect === "clickhouse") && sql[i] === "\\") {
          if (i + 1 < len) val += sql[i + 1];
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            val += '"';
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        val += sql[i];
        i += 1;
      }
      if (!closed) return { ok: false, reason: syntaxErr };
      if (dialect === "postgres" || dialect === "clickhouse") {
        tokens.push({ kind: "quoted_ident", value: val });
        nonLiteralParts.push(`"${val}"`);
      } else {
        tokens.push({ kind: "string", value: "" });
        nonLiteralParts.push('""');
      }
      continue;
    }

    // MySQL / ClickHouse backtick-quoted identifier
    if ((dialect === "mysql" || dialect === "clickhouse") && ch === "`") {
      i += 1;
      let closed = false;
      let val = "";
      while (i < len) {
        if (dialect === "clickhouse" && sql[i] === "\\") {
          if (i + 1 < len) val += sql[i + 1];
          i += 2;
          continue;
        }
        if (sql[i] === "`") {
          if (sql[i + 1] === "`") {
            val += "`";
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        val += sql[i];
        i += 1;
      }
      if (!closed) return { ok: false, reason: syntaxErr };
      tokens.push({ kind: "quoted_ident", value: val });
      nonLiteralParts.push(`\`${val}\``);
      continue;
    }

    // Unquoted word / identifier
    if (isIdentStart(ch, dialect)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(sql[i], dialect)) i += 1;
      const word = sql.slice(start, i);
      tokens.push({ kind: "word", value: word });
      nonLiteralParts.push(word);
      continue;
    }

    // Number
    if (isDigit(ch)) {
      const start = i;
      i += 1;
      while (i < len && isDigit(sql[i])) i += 1;
      const num = sql.slice(start, i);
      tokens.push({ kind: "number", value: num });
      nonLiteralParts.push(num);
      continue;
    }

    // Punctuation / operators
    tokens.push({ kind: "punct", value: ch });
    nonLiteralParts.push(ch);
    i += 1;
  }

  return { ok: true, tokens, nonLiteralText: nonLiteralParts.join(" ") };
}

function parsePgExplainBool(tok: Token): boolean | null {
  if (tok.kind === "word") {
    const up = tok.value.toUpperCase();
    if (up === "TRUE" || up === "ON") return true;
    if (up === "FALSE" || up === "OFF") return false;
  } else if (tok.kind === "number") {
    if (tok.value === "1") return true;
    if (tok.value === "0") return false;
  }
  return null;
}

function skipLeadingParens(tokens: Token[], idx: number): number {
  let j = idx;
  while (j < tokens.length && tokens[j].kind === "punct" && tokens[j].value === "(") {
    j += 1;
  }
  return j;
}

function isParenthesizedQueryStart(tokens: Token[], idx: number, starters: Set<string>): boolean {
  const j = skipLeadingParens(tokens, idx);
  if (j === idx || j >= tokens.length || tokens[j].kind !== "word") {
    return false;
  }
  return starters.has(tokens[j].value.toUpperCase());
}

function validatePgExplain(tokens: Token[]): ValidationResult {
  let idx = 1;
  let isAnalyze = false;

  if (
    idx < tokens.length &&
    tokens[idx].kind === "punct" &&
    tokens[idx].value === "(" &&
    !isParenthesizedQueryStart(tokens, idx, QUERY_STARTERS)
  ) {
    idx += 1;
    // Empty option list EXPLAIN () is invalid
    if (idx >= tokens.length || (tokens[idx].kind === "punct" && tokens[idx].value === ")")) {
      return { ok: false, reason: PG_SYNTAX_ERR };
    }

    while (idx < tokens.length) {
      const optTok = tokens[idx];
      if (!optTok || optTok.kind !== "word") {
        return { ok: false, reason: PG_SYNTAX_ERR };
      }
      const optName = optTok.value.toUpperCase();
      idx += 1;

      const isDelimiter = (t: Token | undefined) =>
        t !== undefined && t.kind === "punct" && (t.value === "," || t.value === ")");

      if (PG_EXPLAIN_BOOL_OPTIONS.has(optName)) {
        let optVal = true;
        if (!isDelimiter(tokens[idx])) {
          const parsed = idx < tokens.length ? parsePgExplainBool(tokens[idx]) : null;
          if (parsed === null) {
            return { ok: false, reason: PG_SYNTAX_ERR };
          }
          optVal = parsed;
          idx += 1;
        }
        if (optName === "ANALYZE" || optName === "ANALYSE") {
          isAnalyze = optVal;
        }
      } else if (optName === "FORMAT") {
        const fmtTok = tokens[idx];
        if (!fmtTok || fmtTok.kind !== "word" || !PG_EXPLAIN_FORMATS.has(fmtTok.value.toUpperCase())) {
          return { ok: false, reason: PG_SYNTAX_ERR };
        }
        idx += 1;
      } else if (optName === "SERIALIZE") {
        if (!isDelimiter(tokens[idx])) {
          const serTok = tokens[idx];
          if (!serTok || serTok.kind !== "word" || !PG_EXPLAIN_SERIALIZE.has(serTok.value.toUpperCase())) {
            return { ok: false, reason: PG_SYNTAX_ERR };
          }
          idx += 1;
        }
      } else {
        return { ok: false, reason: PG_SYNTAX_ERR };
      }

      const sep = tokens[idx];
      if (!sep || sep.kind !== "punct") {
        return { ok: false, reason: PG_SYNTAX_ERR };
      }
      if (sep.value === ",") {
        idx += 1;
        // Reject trailing comma before ')'
        if (idx >= tokens.length || (tokens[idx].kind === "punct" && tokens[idx].value === ")")) {
          return { ok: false, reason: PG_SYNTAX_ERR };
        }
        continue;
      }
      if (sep.value === ")") {
        idx += 1;
        break;
      }
      return { ok: false, reason: PG_SYNTAX_ERR };
    }
  } else {
    // Legacy unparenthesized options: [ANALYZE | ANALYSE] [VERBOSE]
    if (idx < tokens.length && tokens[idx].kind === "word") {
      const up = tokens[idx].value.toUpperCase();
      if (up === "ANALYZE" || up === "ANALYSE") {
        isAnalyze = true;
        idx += 1;
      }
    }
    if (idx < tokens.length && tokens[idx].kind === "word" && tokens[idx].value.toUpperCase() === "VERBOSE") {
      idx += 1;
    }
  }

  const afterParens = skipLeadingParens(tokens, idx);
  const hadLeadingParen = afterParens > idx;
  const stmtTok = tokens[afterParens];
  if (!stmtTok || stmtTok.kind !== "word") {
    return { ok: false, reason: PG_SYNTAX_ERR };
  }
  const stmtHead = stmtTok.value.toUpperCase();
  if (stmtHead === "EXPLAIN" || stmtHead === "ANALYZE" || stmtHead === "ANALYSE") {
    return { ok: false, reason: PG_SYNTAX_ERR };
  }

  const allowed = isAnalyze || hadLeadingParen ? QUERY_STARTERS : PG_PLAIN_EXPLAIN_STARTERS;
  if (allowed.has(stmtHead)) {
    return { ok: true };
  }
  if (BLOCKED_STATEMENT_KEYWORDS.has(stmtHead) || stmtHead === "SHOW") {
    const label = isAnalyze ? "EXPLAIN ANALYZE" : "EXPLAIN";
    return {
      ok: false,
      reason: `Statement type "${stmtHead.toLowerCase()}" is not allowed after ${label}. Set allowWrite: true in config to enable write operations.`,
    };
  }
  return { ok: false, reason: PG_SYNTAX_ERR };
}

function validateMysqlExplain(tokens: Token[]): ValidationResult {
  let idx = 1;
  let isAnalyze = false;

  if (idx < tokens.length && tokens[idx].kind === "word" && tokens[idx].value.toUpperCase() === "ANALYZE") {
    isAnalyze = true;
    idx += 1;
  } else if (
    idx < tokens.length &&
    tokens[idx].kind === "word" &&
    (tokens[idx].value.toUpperCase() === "EXTENDED" || tokens[idx].value.toUpperCase() === "PARTITIONS")
  ) {
    idx += 1;
  }

  // Optional FORMAT = TRADITIONAL | JSON | TREE
  if (idx < tokens.length && tokens[idx].kind === "word" && tokens[idx].value.toUpperCase() === "FORMAT") {
    idx += 1;
    if (idx >= tokens.length || tokens[idx].kind !== "punct" || tokens[idx].value !== "=") {
      return { ok: false, reason: MYSQL_SYNTAX_ERR };
    }
    idx += 1;
    const fmtTok = tokens[idx];
    if (!fmtTok || fmtTok.kind !== "word" || !MYSQL_EXPLAIN_FORMATS.has(fmtTok.value.toUpperCase())) {
      return { ok: false, reason: MYSQL_SYNTAX_ERR };
    }
    idx += 1;
  }

  // EXPLAIN [FORMAT=...] FOR CONNECTION <id> (not valid with ANALYZE)
  if (!isAnalyze && idx < tokens.length && tokens[idx].kind === "word" && tokens[idx].value.toUpperCase() === "FOR") {
    const connTok = tokens[idx + 1];
    const idTok = tokens[idx + 2];
    if (
      connTok?.kind === "word" &&
      connTok.value.toUpperCase() === "CONNECTION" &&
      idTok?.kind === "number" &&
      idx + 3 === tokens.length
    ) {
      return { ok: true };
    }
    return { ok: false, reason: MYSQL_SYNTAX_ERR };
  }

  const afterParens = skipLeadingParens(tokens, idx);
  const hadLeadingParen = afterParens > idx;
  const stmtTok = tokens[afterParens];
  if (!stmtTok || stmtTok.kind !== "word") {
    return { ok: false, reason: MYSQL_SYNTAX_ERR };
  }
  const stmtHead = stmtTok.value.toUpperCase();
  if (stmtHead === "EXPLAIN" || stmtHead === "DESC" || stmtHead === "DESCRIBE") {
    return { ok: false, reason: MYSQL_SYNTAX_ERR };
  }

  const allowed = isAnalyze || hadLeadingParen ? QUERY_STARTERS : MYSQL_PLAIN_EXPLAIN_STARTERS;
  if (allowed.has(stmtHead)) {
    return { ok: true };
  }
  if (BLOCKED_STATEMENT_KEYWORDS.has(stmtHead) || stmtHead === "SHOW") {
    const label = isAnalyze ? "EXPLAIN ANALYZE" : "EXPLAIN";
    return {
      ok: false,
      reason: `Statement type "${stmtHead.toLowerCase()}" is not allowed after ${label}. Set allowWrite: true in config to enable write operations.`,
    };
  }
  return { ok: false, reason: MYSQL_SYNTAX_ERR };
}

function validateMysqlDescribe(tokens: Token[]): ValidationResult {
  const next = tokens[1];
  if (!next) {
    return { ok: false, reason: MYSQL_SYNTAX_ERR };
  }
  if (next.kind === "punct" && next.value === "(") {
    return validateMysqlExplain(tokens);
  }
  if (next.kind === "word") {
    const up = next.value.toUpperCase();
    if (up === "EXPLAIN" || up === "DESC" || up === "DESCRIBE") {
      return { ok: false, reason: MYSQL_SYNTAX_ERR };
    }
    if (up === "ANALYZE" || up === "FORMAT" || up === "EXTENDED" || up === "PARTITIONS" || up === "FOR") {
      return validateMysqlExplain(tokens);
    }
    if (BLOCKED_STATEMENT_KEYWORDS.has(up) && !MYSQL_PLAIN_EXPLAIN_STARTERS.has(up)) {
      return {
        ok: false,
        reason: `Statement type "${up.toLowerCase()}" is not allowed after DESCRIBE. Set allowWrite: true in config to enable write operations.`,
      };
    }
  }
  return { ok: true };
}

function validateClickHouseExplain(tokens: Token[]): ValidationResult {
  let idx = 1;
  const next = tokens[idx];
  if (!next) {
    return { ok: false, reason: MYSQL_SYNTAX_ERR };
  }

  if (next.kind === "word") {
    const up = next.value.toUpperCase();

    // EXPLAIN CURRENT TRANSACTION (standalone read-only inspection)
    if (
      up === "CURRENT" &&
      tokens[idx + 1]?.kind === "word" &&
      tokens[idx + 1].value.toUpperCase() === "TRANSACTION" &&
      idx + 2 === tokens.length
    ) {
      return { ok: true };
    }

    // Optional ClickHouse EXPLAIN type: AST | SYNTAX | PLAN | PIPELINE | ESTIMATE | QUERY TREE
    if (CH_EXPLAIN_KINDS.has(up)) {
      idx += 1;
    } else if (
      up === "QUERY" &&
      tokens[idx + 1]?.kind === "word" &&
      tokens[idx + 1].value.toUpperCase() === "TREE"
    ) {
      idx += 2;
    }

    // Optional comma-separated setting = value list (e.g. header = 1, actions = 1)
    while (
      idx + 2 < tokens.length &&
      tokens[idx].kind === "word" &&
      tokens[idx + 1].kind === "punct" &&
      tokens[idx + 1].value === "="
    ) {
      const valTok = tokens[idx + 2];
      if (valTok.kind !== "word" && valTok.kind !== "number" && valTok.kind !== "string") {
        return { ok: false, reason: MYSQL_SYNTAX_ERR };
      }
      idx += 3;
      if (tokens[idx]?.kind === "punct" && tokens[idx].value === ",") {
        idx += 1;
        // Reject trailing comma not followed by another key = value setting
        if (
          idx + 2 >= tokens.length ||
          tokens[idx].kind !== "word" ||
          tokens[idx + 1].kind !== "punct" ||
          tokens[idx + 1].value !== "="
        ) {
          return { ok: false, reason: MYSQL_SYNTAX_ERR };
        }
      } else {
        break;
      }
    }
  }

  const afterParens = skipLeadingParens(tokens, idx);
  const stmtTok = tokens[afterParens];
  if (!stmtTok || stmtTok.kind !== "word") {
    return { ok: false, reason: MYSQL_SYNTAX_ERR };
  }
  const stmtHead = stmtTok.value.toUpperCase();
  if (stmtHead === "EXPLAIN") {
    return { ok: false, reason: MYSQL_SYNTAX_ERR };
  }
  if (CH_EXPLAIN_STARTERS.has(stmtHead)) {
    return { ok: true };
  }
  if (BLOCKED_STATEMENT_KEYWORDS.has(stmtHead) || stmtHead === "SHOW") {
    return {
      ok: false,
      reason: `Statement type "${stmtHead.toLowerCase()}" is not allowed after EXPLAIN. Set allowWrite: true in config to enable write operations.`,
    };
  }
  return { ok: false, reason: MYSQL_SYNTAX_ERR };
}

function validateReadOnlyByDialect(sql: string, dialect: "postgres" | "mysql" | "clickhouse"): ValidationResult {
  if (dialect === "mysql") {
    const fileIoKeyword = findMysqlReadOnlyFileIoKeyword(sql);
    if (fileIoKeyword) {
      return {
        ok: false,
        reason: `File I/O keyword "${fileIoKeyword}" is not allowed in MySQL read-only mode.`,
      };
    }
  }

  const syntaxErr = dialect === "postgres" ? PG_SYNTAX_ERR : MYSQL_SYNTAX_ERR;
  const scanned = scanSql(sql, dialect);
  if (!scanned.ok) {
    return scanned;
  }

  if (dialect !== "mysql" && FILE_IO_RE.test(scanned.nonLiteralText)) {
    return {
      ok: false,
      reason: "File I/O (INTO OUTFILE/DUMPFILE, LOAD_FILE, LOAD DATA) is not allowed",
    };
  }

  const { tokens } = scanned;
  if (tokens.length === 0) {
    return { ok: false, reason: syntaxErr };
  }

  // Block PostgreSQL set_config() calls (including schema-qualified / quoted forms)
  // because set_config(..., is_local=false) mutates session GUCs even inside BEGIN READ ONLY.
  if (dialect === "postgres") {
    for (let i = 0; i < tokens.length - 1; i++) {
      const tok = tokens[i];
      const next = tokens[i + 1];
      if (
        (tok.kind === "word" || tok.kind === "quoted_ident") &&
        tok.value.toLowerCase() === "set_config" &&
        next.kind === "punct" &&
        next.value === "("
      ) {
        return {
          ok: false,
          reason: "set_config() is not allowed in read-only mode.",
        };
      }
    }
  }

  // Parenthesized queries: e.g. (SELECT 1) UNION ALL (SELECT 2)
  // After stripping leading parentheses, the inner statement must still be a read-only query.
  const first = tokens[0];
  if (first.kind === "punct" && first.value === "(") {
    const afterParens = skipLeadingParens(tokens, 0);
    const innerTok = tokens[afterParens];
    if (!innerTok || innerTok.kind !== "word") {
      return { ok: false, reason: syntaxErr };
    }
    const innerHead = innerTok.value.toUpperCase();
    const allowedParenStarters = dialect === "clickhouse" ? CH_EXPLAIN_STARTERS : QUERY_STARTERS;
    if (allowedParenStarters.has(innerHead)) {
      return { ok: true };
    }
    if (BLOCKED_STATEMENT_KEYWORDS.has(innerHead)) {
      return {
        ok: false,
        reason: `Statement type "${innerHead.toLowerCase()}" is not allowed. Only SELECT, SHOW, DESCRIBE, EXPLAIN are permitted. Set allowWrite: true in config to enable write operations.`,
      };
    }
    return { ok: false, reason: syntaxErr };
  }

  if (first.kind !== "word") {
    return { ok: false, reason: syntaxErr };
  }
  const head = first.value.toUpperCase();

  if (QUERY_STARTERS.has(head) || head === "SHOW") {
    return { ok: true };
  }
  if (head === "EXPLAIN") {
    if (dialect === "postgres") return validatePgExplain(tokens);
    if (dialect === "mysql") return validateMysqlExplain(tokens);
    return validateClickHouseExplain(tokens);
  }
  if (dialect === "mysql" && (head === "DESC" || head === "DESCRIBE")) {
    return validateMysqlDescribe(tokens);
  }
  if (dialect === "mysql" && head === "CHECKSUM") {
    const next = tokens[1];
    const tbl = tokens[2];
    const nextUp = next?.kind === "word" ? next.value.toUpperCase() : "";
    if (
      (nextUp === "TABLE" || nextUp === "TABLES") &&
      tbl &&
      (tbl.kind === "word" || tbl.kind === "quoted_ident")
    ) {
      return { ok: true };
    }
    return { ok: false, reason: syntaxErr };
  }
  if (dialect === "clickhouse" && (head === "DESC" || head === "DESCRIBE" || head === "EXISTS")) {
    if (tokens.length < 2) {
      return { ok: false, reason: syntaxErr };
    }
    return { ok: true };
  }
  if (BLOCKED_STATEMENT_KEYWORDS.has(head)) {
    return {
      ok: false,
      reason: `Statement type "${head.toLowerCase()}" is not allowed. Only SELECT, SHOW, DESCRIBE, EXPLAIN are permitted. Set allowWrite: true in config to enable write operations.`,
    };
  }
  return { ok: false, reason: syntaxErr };
}

export function validateSql(sql: string, allowWrite = false, dbType?: DbType): ValidationResult {
  // Dialect-aware read-only validation for PostgreSQL, MySQL, and ClickHouse (backed by DB-level read-only guards)
  if (!allowWrite && (dbType === "postgres" || dbType === "mysql" || dbType === "clickhouse")) {
    return validateReadOnlyByDialect(sql, dbType);
  }

  // Always block multi-statement (injection risk)
  if (MULTI_STATEMENT_RE.test(sql)) {
    return { ok: false, reason: "Multi-statement SQL is not allowed" };
  }

  // Always block file I/O — parses as an ordinary statement but reads/writes host files
  if (FILE_IO_RE.test(sql)) {
    return { ok: false, reason: "File I/O (INTO OUTFILE/DUMPFILE, LOAD_FILE, LOAD DATA) is not allowed" };
  }

  // If allowWrite, only block DROP/TRUNCATE and multi-statement
  if (allowWrite) {
    const parser = new Parser();
    try {
      const ast = parser.astify(sql, { database: "MySQL" });
      const statements = Array.isArray(ast) ? ast : [ast];
      for (const stmt of statements) {
        if (DANGEROUS_TYPES.has(stmt.type?.toLowerCase())) {
          return { ok: false, reason: `"${stmt.type}" is always blocked, even with allowWrite.` };
        }
      }
    } catch {
      // Fail-closed: an unparseable query could hide a DROP/TRUNCATE, so reject it.
      return { ok: false, reason: "Could not parse SQL; rejected so DROP/TRUNCATE stay blocked." };
    }
    return { ok: true };
  }

  // ClickHouse and unspecified dbType: keep existing MySQL-dialect AST validation unchanged
  const parser = new Parser();
  try {
    const ast = parser.astify(sql, { database: "MySQL" });
    const statements = Array.isArray(ast) ? ast : [ast];
    for (const stmt of statements) {
      if (!ALLOWED_TYPES.has(stmt.type?.toLowerCase())) {
        return {
          ok: false,
          reason: `Statement type "${stmt.type}" is not allowed. Only SELECT, SHOW, DESCRIBE, EXPLAIN are permitted. Set allowWrite: true in config to enable write operations.`,
        };
      }
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: MYSQL_SYNTAX_ERR };
  }
}
