import { createClient } from "@clickhouse/client";
import type { ClickHouseClient } from "@clickhouse/client";
import https from "node:https";
import type { ConnectionConfig, QueryResult } from "../types.js";

let clients = new Map<string, ClickHouseClient>();
let readonlyModeByKey = new Map<string, "1" | "2">();

function getClient(key: string, config: ConnectionConfig): ClickHouseClient {
  if (!clients.has(key)) {
    const protocol = config.tls ? "https" : "http";
    // When connecting via an SSH tunnel, config.host is rewritten to 127.0.0.1,
    // so tlsServername preserves the original remote hostname for TLS SNI and cert verification.
    const needsCustomAgent =
      config.tls && (config.tlsRejectUnauthorized === false || Boolean(config.tlsServername));
    clients.set(key, createClient({
      url: `${protocol}://${config.host}:${config.port}`,
      username: config.user,
      password: config.password,
      database: config.database,
      request_timeout: 5000,
      ...(needsCustomAgent
        ? {
            http_agent: new https.Agent({
              rejectUnauthorized: config.tlsRejectUnauthorized ?? true,
              ...(config.tlsServername ? { servername: config.tlsServername } : {}),
            }),
          }
        : {}),
    }));
  }
  return clients.get(key)!;
}

function isClickHouseWhitespace(ch: string): boolean {
  if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
    return true;
  }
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

function skipClickHouseTrivia(sql: string, pos: number): number | null {
  let i = pos;
  const len = sql.length;
  while (i < len) {
    const ch = sql[i];
    if (isClickHouseWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "#" && (i + 1 >= len || sql[i + 1] === "!" || sql[i + 1] === " ")) {
      i += 1;
      while (i < len && sql[i] !== "\n") i += 1;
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

function isExplainAstQuery(sql: string): boolean {
  let i = skipClickHouseTrivia(sql, 0);
  if (i === null) return false;
  const readWord = (): string | null => {
    if (i === null || i >= sql.length) return null;
    const ch = sql[i];
    if (!((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_")) return null;
    const start = i;
    i += 1;
    while (
      i < sql.length &&
      ((sql[i] >= "a" && sql[i] <= "z") ||
        (sql[i] >= "A" && sql[i] <= "Z") ||
        (sql[i] >= "0" && sql[i] <= "9") ||
        sql[i] === "_")
    ) {
      i += 1;
    }
    return sql.slice(start, i).toUpperCase();
  };
  if (readWord() !== "EXPLAIN") return false;
  i = skipClickHouseTrivia(sql, i);
  if (i === null) return false;
  return readWord() === "AST";
}

// ClickHouse requires LIKE/ILIKE after SHOW [CHANGED] SETTINGS; adapt bare read-only
// commands to an equivalent full LIKE '%' match without touching other queries.
function normalizeBareShowSettings(sql: string): string {
  const words: string[] = [];
  let seenSemi = false;
  let i: number | null = 0;
  while (i !== null && i < sql.length) {
    i = skipClickHouseTrivia(sql, i);
    if (i === null) return sql;
    if (i >= sql.length) break;
    if (seenSemi) return sql;
    const ch = sql[i];
    if (ch === ";") {
      seenSemi = true;
      i += 1;
      continue;
    }
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_") {
      const start = i;
      i += 1;
      while (
        i < sql.length &&
        ((sql[i] >= "a" && sql[i] <= "z") ||
          (sql[i] >= "A" && sql[i] <= "Z") ||
          (sql[i] >= "0" && sql[i] <= "9") ||
          sql[i] === "_")
      ) {
        i += 1;
      }
      words.push(sql.slice(start, i).toUpperCase());
      if (words.length > 3) return sql;
      continue;
    }
    return sql;
  }

  if (words.length === 2 && words[0] === "SHOW" && words[1] === "SETTINGS") {
    return "SHOW SETTINGS LIKE '%'";
  }
  if (
    words.length === 3 &&
    words[0] === "SHOW" &&
    words[1] === "CHANGED" &&
    words[2] === "SETTINGS"
  ) {
    return "SHOW CHANGED SETTINGS LIKE '%'";
  }
  return sql;
}

function isReadonlySettingLockedError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = e.code === undefined || e.code === null ? "" : String(e.code);
  if (code !== "164" && code !== "452") return false;
  const msg = typeof e.message === "string" ? e.message : "";
  return /cannot modify\s+['"]?readonly['"]?\s+setting|setting\s+['"]?readonly['"]?\s+shouldn't be changed|readonly.*const/i.test(
    msg,
  );
}

export async function queryClickHouse(key: string, config: ConnectionConfig, sql: string): Promise<QueryResult> {
  const client = getClient(key, config);
  const effectiveSql = config.allowWrite ? sql : normalizeBareShowSettings(sql);
  // ClickHouse attaches @clickhouse/client's appended FORMAT clause to the inner SELECT
  // of EXPLAIN AST, returning plain text instead of JSONEachRow.
  const isExplainAst = isExplainAstQuery(effectiveSql);
  const format = isExplainAst ? "TabSeparatedRaw" : "JSONEachRow";

  let resultSet;
  if (config.allowWrite) {
    resultSet = await client.query({ query: effectiveSql, format });
  } else {
    const initialMode = readonlyModeByKey.get(key) ?? "2";
    try {
      resultSet = await client.query({
        query: effectiveSql,
        format,
        clickhouse_settings: { readonly: initialMode },
      });
    } catch (err) {
      if (initialMode === "2" && isReadonlySettingLockedError(err)) {
        // Account itself is fixed at readonly=1; retry with readonly=1 (never omit readonly).
        resultSet = await client.query({
          query: effectiveSql,
          format,
          clickhouse_settings: { readonly: "1" },
        });
        if (!/\breadonly\b/i.test(effectiveSql)) {
          readonlyModeByKey.set(key, "1");
        }
      } else {
        throw err;
      }
    }
  }

  if (isExplainAst) {
    const text = await resultSet.text();
    const rows = text
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .map((explain) => ({ explain }));
    return {
      columns: rows.length ? ["explain"] : [],
      rows,
      rowCount: rows.length,
    };
  }

  const rows = await resultSet.json<Record<string, unknown>>();
  return {
    columns: rows.length ? Object.keys(rows[0]) : [],
    rows,
    rowCount: rows.length,
  };
}

export async function listTablesClickHouse(key: string, config: ConnectionConfig): Promise<string[]> {
  const result = await queryClickHouse(key, config, "SHOW TABLES");
  return result.rows.map((r) => Object.values(r)[0] as string);
}

export async function describeTableClickHouse(key: string, config: ConnectionConfig, table: string): Promise<QueryResult> {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) {
    throw new Error(`Invalid table name: ${table}`);
  }
  return queryClickHouse(key, config, `DESCRIBE TABLE \`${table}\``);
}

export async function closeClickHousePool(key: string): Promise<void> {
  readonlyModeByKey.delete(key);
  const client = clients.get(key);
  if (!client) return;
  clients.delete(key);
  try {
    await client.close();
  } catch {
    // Ignore teardown errors on clients backed by a dropped SSH tunnel
  }
}

export async function closeClickHousePools(): Promise<void> {
  for (const client of clients.values()) {
    await client.close();
  }
  clients = new Map();
  readonlyModeByKey = new Map();
}
