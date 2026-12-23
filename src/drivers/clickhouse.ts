import { createClient } from "@clickhouse/client";
import type { ClickHouseClient } from "@clickhouse/client";
import https from "node:https";
import type { ConnectionConfig, QueryResult } from "../types.js";

let clients = new Map<string, ClickHouseClient>();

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

const EXPLAIN_AST_RE = /^\s*(?:\/\*[\s\S]*?\*\/\s*|--[^\n]*\n\s*)*EXPLAIN\s+AST\b/i;

// ClickHouse requires LIKE/ILIKE after SHOW [CHANGED] SETTINGS; adapt bare read-only
// commands to an equivalent full LIKE '%' match without touching other queries.
function normalizeBareShowSettings(sql: string): string {
  const words: string[] = [];
  let seenSemi = false;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) return sql;
      i = end + 2;
      continue;
    }
    if (seenSemi) return sql;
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

export async function queryClickHouse(key: string, config: ConnectionConfig, sql: string): Promise<QueryResult> {
  const client = getClient(key, config);
  const readOnlySettings = config.allowWrite ? undefined : { readonly: "1" };
  const effectiveSql = config.allowWrite ? sql : normalizeBareShowSettings(sql);

  // ClickHouse attaches @clickhouse/client's appended FORMAT clause to the inner SELECT
  // of EXPLAIN AST, returning plain text instead of JSONEachRow.
  if (EXPLAIN_AST_RE.test(effectiveSql)) {
    const resultSet = await client.query({
      query: effectiveSql,
      format: "TabSeparatedRaw",
      ...(readOnlySettings ? { clickhouse_settings: readOnlySettings } : {}),
    });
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

  const resultSet = await client.query({
    query: effectiveSql,
    format: "JSONEachRow",
    ...(readOnlySettings ? { clickhouse_settings: readOnlySettings } : {}),
  });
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
}
