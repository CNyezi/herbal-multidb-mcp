import pg from "pg";
import type { ConnectionConfig, QueryResult } from "../types.js";

let pools = new Map<string, pg.Pool>();

function getPool(key: string, config: ConnectionConfig): pg.Pool {
  if (!pools.has(key)) {
    pools.set(key, new pg.Pool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password,
      // When connecting via an SSH tunnel, config.host is rewritten to 127.0.0.1,
      // so tlsServername preserves the original remote hostname for TLS SNI and cert verification.
      ssl: config.tls
        ? {
            rejectUnauthorized: config.tlsRejectUnauthorized ?? true,
            ...(config.tlsServername ? { servername: config.tlsServername } : {}),
          }
        : undefined,
      max: 3,
      connectionTimeoutMillis: 5000,
    }));
  }
  return pools.get(key)!;
}

function isRecoverablePgServerError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: unknown; severity?: unknown };
  if (e.severity !== "ERROR" || typeof e.code !== "string") return false;
  return !e.code.startsWith("08") && !e.code.startsWith("57P");
}

type ExtendedQueryConfig = pg.QueryConfig & { queryMode: "extended" };

async function runReadOnlyQuery(pool: pg.Pool, sql: string): Promise<pg.QueryResult> {
  const client = await pool.connect();
  let destroy = false;
  let clientErrored = false;
  let clientError: unknown;
  let inTransaction = false;

  const onError = (err: unknown) => {
    if (!clientErrored) {
      clientErrored = true;
      clientError = err;
    }
    destroy = true;
  };

  if (typeof client.on === "function") {
    client.on("error", onError);
  }

  let queryResult: pg.QueryResult | undefined;
  let queryError: unknown;
  let hasQueryError = false;
  let rollbackError: unknown;
  let hasRollbackError = false;

  try {
    try {
      await client.query("BEGIN READ ONLY");
      inTransaction = true;
      const extendedQuery: ExtendedQueryConfig = { text: sql, queryMode: "extended" };
      queryResult = await client.query(extendedQuery);
    } catch (err) {
      hasQueryError = true;
      queryError = err;
      if (!inTransaction || !isRecoverablePgServerError(err)) {
        destroy = true;
      }
    }

    if (inTransaction && !clientErrored && !destroy) {
      try {
        await client.query("ROLLBACK");
      } catch (err) {
        destroy = true;
        hasRollbackError = true;
        rollbackError = err;
      }
    } else if (!inTransaction) {
      destroy = true;
    }
  } finally {
    if (typeof client.removeListener === "function") {
      client.removeListener("error", onError);
    }
    client.release(destroy ? true : undefined);
  }

  if (hasQueryError) {
    throw queryError;
  }
  if (clientErrored) {
    throw clientError;
  }
  if (hasRollbackError) {
    throw rollbackError;
  }
  return queryResult!;
}

export async function queryPostgres(key: string, config: ConnectionConfig, sql: string): Promise<QueryResult> {
  const pool = getPool(key, config);
  const result = config.allowWrite
    ? await pool.query(sql)
    : await runReadOnlyQuery(pool, sql);
  return {
    columns: result.fields.map((f) => f.name),
    rows: result.rows,
    rowCount: result.rowCount ?? result.rows.length,
  };
}

export async function listTablesPostgres(key: string, config: ConnectionConfig): Promise<string[]> {
  const result = await queryPostgres(key, config,
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"
  );
  return result.rows.map((r) => (r as { tablename: string }).tablename);
}

export async function describeTablePostgres(key: string, config: ConnectionConfig, table: string): Promise<QueryResult> {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) {
    throw new Error(`Invalid table name: ${table}`);
  }
  return queryPostgres(key, config,
    `SELECT column_name, data_type, is_nullable, column_default
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = '${table}'
     ORDER BY ordinal_position`
  );
}

export async function closePostgresPool(key: string): Promise<void> {
  const pool = pools.get(key);
  if (!pool) return;
  pools.delete(key);
  try {
    await pool.end();
  } catch {
    // Ignore teardown errors on pools backed by a dropped SSH tunnel
  }
}

export async function closePostgresPools(): Promise<void> {
  for (const pool of pools.values()) {
    await pool.end();
  }
  pools = new Map();
}
