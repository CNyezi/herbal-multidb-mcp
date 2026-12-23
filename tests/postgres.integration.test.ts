import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConnectionConfig } from "../src/types.js";
import {
  closePostgresPools,
  describeTablePostgres,
  listTablesPostgres,
  queryPostgres,
} from "../src/drivers/postgres.js";

const TEST_PORT = process.env.HERBAL_TEST_PG_PORT ? Number(process.env.HERBAL_TEST_PG_PORT) : 0;
const TEST_HOST = process.env.HERBAL_TEST_PG_HOST ?? "127.0.0.1";
const TEST_DB = process.env.HERBAL_TEST_PG_DB ?? "herbal_pg_ro_test";
const TEST_USER = process.env.HERBAL_TEST_PG_USER ?? "herbal_test";
const TEST_PASSWORD = process.env.HERBAL_TEST_PG_PASSWORD ?? "herbal_test";
const EXPECTED_MARKER = process.env.HERBAL_TEST_PG_MARKER ?? "herbal-isolated-ro-test";

const shouldRun = Boolean(TEST_PORT);

describe.skipIf(!shouldRun)("postgres real isolated DB read-only guard", () => {
  const SUITE_DB = `herbal_pg_ro_test_driver_${process.pid}`;
  const SUITE_TIMEOUT_ROLE = `ro_timeout_driver_${process.pid}`;
  let bootstrapPool: pg.Pool;
  let adminPool: pg.Pool;

  const baseConfig: ConnectionConfig = {
    type: "postgres",
    host: TEST_HOST,
    port: TEST_PORT,
    database: SUITE_DB,
    user: TEST_USER,
    password: TEST_PASSWORD,
  };

  const timeoutConfig: ConnectionConfig = {
    ...baseConfig,
    user: SUITE_TIMEOUT_ROLE,
    password: "ro_timeout_pass",
  };

  async function snapshotRows() {
    const res = await adminPool.query<{ id: number; name: string }>(
      "SELECT id, name FROM ro_items ORDER BY id",
    );
    return res.rows;
  }

  async function countIdleInTx(appDb: string): Promise<number> {
    const res = await adminPool.query<{ n: string }>(
      `SELECT count(*)::text AS n
       FROM pg_stat_activity
       WHERE datname = $1
         AND pid <> pg_backend_pid()
         AND state LIKE 'idle in transaction%'`,
      [appDb],
    );
    return Number(res.rows[0].n);
  }

  beforeAll(async () => {
    if (TEST_HOST !== "127.0.0.1" && TEST_HOST !== "localhost") {
      throw new Error(`Refusing non-loopback test host: ${TEST_HOST}`);
    }
    if (TEST_DB !== "herbal_pg_ro_test") {
      throw new Error(`Refusing unexpected test database name: ${TEST_DB}`);
    }

    bootstrapPool = new pg.Pool({
      host: TEST_HOST,
      port: TEST_PORT,
      database: TEST_DB,
      user: TEST_USER,
      password: TEST_PASSWORD,
      max: 1,
      connectionTimeoutMillis: 5000,
    });

    // Verify isolated bootstrap DB identity before creating per-suite database
    const idCheck = await bootstrapPool.query<{
      db: string;
      usr: string;
      server_port: number;
      version_num: string;
    }>(
      `SELECT current_database() AS db,
              current_user AS usr,
              inet_server_port() AS server_port,
              current_setting('server_version_num') AS version_num`,
    );
    const info = idCheck.rows[0];
    expect(info.db).toBe("herbal_pg_ro_test");
    expect(info.usr).toBe(TEST_USER);

    await bootstrapPool.query(`DROP DATABASE IF EXISTS "${SUITE_DB}"`);
    await bootstrapPool.query(`CREATE DATABASE "${SUITE_DB}"`);

    adminPool = new pg.Pool({
      host: TEST_HOST,
      port: TEST_PORT,
      database: SUITE_DB,
      user: TEST_USER,
      password: TEST_PASSWORD,
      max: 2,
      connectionTimeoutMillis: 5000,
    });

    await adminPool.query(`
      CREATE TABLE ro_guard_marker (
        marker text PRIMARY KEY,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      INSERT INTO ro_guard_marker (marker) VALUES ('${EXPECTED_MARKER}');
      CREATE TABLE ro_items (
        id serial PRIMARY KEY,
        name text NOT NULL
      );
      INSERT INTO ro_items (name) VALUES ('alpha'), ('beta');
      DROP ROLE IF EXISTS "${SUITE_TIMEOUT_ROLE}";
      CREATE ROLE "${SUITE_TIMEOUT_ROLE}" LOGIN PASSWORD 'ro_timeout_pass';
      GRANT USAGE ON SCHEMA public TO "${SUITE_TIMEOUT_ROLE}";
      GRANT SELECT ON ro_items, ro_guard_marker TO "${SUITE_TIMEOUT_ROLE}";
      ALTER ROLE "${SUITE_TIMEOUT_ROLE}" SET statement_timeout = '150ms';
    `);
  });

  afterAll(async () => {
    await closePostgresPools();
    let remainingIdleInTx = 0;
    try {
      if (adminPool) {
        remainingIdleInTx = await countIdleInTx(SUITE_DB);
        await adminPool.end();
      }
    } finally {
      if (bootstrapPool) {
        await bootstrapPool.query(`DROP DATABASE IF EXISTS "${SUITE_DB}"`);
        await bootstrapPool.query(`DROP ROLE IF EXISTS "${SUITE_TIMEOUT_ROLE}"`);
        await bootstrapPool.end();
      }
    }
    expect(remainingIdleInTx).toBe(0);
  });

  it("reads synthetic data and reports transaction_read_only = on", async () => {
    const marker = await queryPostgres(
      "it:ro",
      baseConfig,
      "SELECT marker FROM ro_guard_marker",
    );
    expect(marker.rows).toEqual([{ marker: EXPECTED_MARKER }]);

    const ro = await queryPostgres("it:ro", baseConfig, "SHOW transaction_read_only");
    expect(ro.rows).toEqual([{ transaction_read_only: "on" }]);

    const setting = await queryPostgres(
      "it:ro",
      baseConfig,
      "SELECT current_setting('transaction_read_only') AS ro",
    );
    expect(setting.rows).toEqual([{ ro: "on" }]);

    const tables = await listTablesPostgres("it:ro", baseConfig);
    expect(tables).toContain("ro_items");

    const desc = await describeTablePostgres("it:ro", baseConfig, "ro_items");
    expect(desc.rows.map((r) => r.column_name)).toEqual(["id", "name"]);

    // Verify extended queryMode still supports SHOW ALL, EXPLAIN (ANALYZE, FORMAT JSON), TABLE, and trailing ';'
    const showAll = await queryPostgres("it:ro", baseConfig, "SHOW ALL");
    expect(showAll.rows.length).toBeGreaterThan(50);
    const expJson = await queryPostgres(
      "it:ro",
      baseConfig,
      "EXPLAIN (ANALYZE, FORMAT JSON) SELECT * FROM ro_items",
    );
    expect(expJson.rows).toHaveLength(1);
    const tbl = await queryPostgres("it:ro", baseConfig, "TABLE ro_items");
    expect(tbl.rows).toHaveLength(2);
    const semi = await queryPostgres("it:ro", baseConfig, "SELECT 1 AS ok;");
    expect(semi.rows).toEqual([{ ok: 1 }]);

    expect(await countIdleInTx(SUITE_DB)).toBe(0);
  });

  it("rejects multi-statement COMMIT+INSERT bypasses at protocol level via extended queryMode without changing rows", async () => {
    const before = await snapshotRows();

    for (const sql of [
      "SELECT 1 --\r; COMMIT; INSERT INTO ro_items (name) VALUES ('bypass-cr')",
      "SELECT 1 AS é$$; COMMIT; INSERT INTO ro_items (name) VALUES ('bypass-nonascii-ident'); SELECT 1 AS é$$",
      "SELECT $é$'$é$; COMMIT; INSERT INTO ro_items (name) VALUES ('bypass-nonascii-dollar'); --'",
    ]) {
      await expect(queryPostgres("it:ro", baseConfig, sql)).rejects.toMatchObject({
        code: "42601",
      });
    }

    expect(await snapshotRows()).toEqual(before);
    expect(await countIdleInTx(SUITE_DB)).toBe(0);
  });

  it("blocks INSERT, UPDATE, and DELETE without changing table data", async () => {
    const before = await snapshotRows();

    for (const sql of [
      "INSERT INTO ro_items (name) VALUES ('should-fail')",
      "UPDATE ro_items SET name = 'mutated' WHERE id = 1",
      "DELETE FROM ro_items WHERE id = 1",
    ]) {
      await expect(queryPostgres("it:ro", baseConfig, sql)).rejects.toMatchObject({
        code: "25006",
      });
    }

    expect(await snapshotRows()).toEqual(before);
    expect(await countIdleInTx(SUITE_DB)).toBe(0);
  });

  it("blocks writable WITH CTEs (INSERT/UPDATE/DELETE) without changing table data", async () => {
    const before = await snapshotRows();

    for (const sql of [
      "WITH c AS (INSERT INTO ro_items (name) VALUES ('cte-ins') RETURNING id) SELECT * FROM c",
      "WITH c AS (UPDATE ro_items SET name = 'cte-upd' WHERE id = 1 RETURNING id) SELECT * FROM c",
      "WITH c AS (DELETE FROM ro_items WHERE id = 1 RETURNING id) SELECT * FROM c",
    ]) {
      await expect(queryPostgres("it:ro", baseConfig, sql)).rejects.toMatchObject({
        code: "25006",
      });
    }

    expect(await snapshotRows()).toEqual(before);
    expect(await countIdleInTx(SUITE_DB)).toBe(0);
  });

  it("blocks SELECT INTO without creating a table", async () => {
    await expect(
      queryPostgres("it:ro", baseConfig, "SELECT * INTO ro_items_copy FROM ro_items"),
    ).rejects.toMatchObject({
      code: "25006",
    });

    const exists = await adminPool.query<{ tbl: string | null }>(
      "SELECT to_regclass('public.ro_items_copy')::text AS tbl",
    );
    expect(exists.rows[0].tbl).toBeNull();
    expect(await countIdleInTx(SUITE_DB)).toBe(0);
  });

  it("recovers cleanly after query exception and PostgreSQL statement_timeout (57014)", async () => {
    await expect(queryPostgres("it:ro", baseConfig, "SELECT 1/0")).rejects.toMatchObject({
      code: "22012",
    });
    const afterDiv = await queryPostgres("it:ro", baseConfig, "SELECT count(*)::int AS n FROM ro_items");
    expect(afterDiv.rows).toEqual([{ n: 2 }]);

    await expect(
      queryPostgres("it:timeout", timeoutConfig, "SELECT pg_sleep(5)"),
    ).rejects.toMatchObject({
      code: "57014",
    });
    const afterTimeout = await queryPostgres(
      "it:timeout",
      timeoutConfig,
      "SELECT count(*)::int AS n FROM ro_items",
    );
    expect(afterTimeout.rows).toEqual([{ n: 2 }]);

    expect(await countIdleInTx(SUITE_DB)).toBe(0);
  });

  it("discards terminated backend (57P01) and succeeds on a fresh connection", async () => {
    const appName = "herbal_ro_kill_test";
    const killKey = "it:kill";
    const killCfg: ConnectionConfig = { ...baseConfig };

    const pidRes = await queryPostgres(killKey, killCfg, "SELECT pg_backend_pid() AS pid");
    const firstPid = pidRes.rows[0].pid as number;

    const sleepResult = queryPostgres(
      killKey,
      killCfg,
      `SELECT pg_sleep(5) /* ${appName} */`,
    )
      .then(() => ({ ok: true as const, err: null }))
      .catch((err: unknown) => ({ ok: false as const, err }));

    // Wait briefly until the backend is running pg_sleep, then terminate it from adminPool
    let killed = false;
    for (let i = 0; i < 40; i++) {
      const act = await adminPool.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
         WHERE datname = $1 AND state = 'active' AND query LIKE $2`,
        [SUITE_DB, `%${appName}%`],
      );
      if (act.rows.length > 0) {
        await adminPool.query("SELECT pg_terminate_backend($1)", [act.rows[0].pid]);
        killed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(killed).toBe(true);

    const outcome = await sleepResult;
    expect(outcome.ok).toBe(false);
    expect(outcome.err).toMatchObject({ code: "57P01" });

    const recovered = await queryPostgres(killKey, killCfg, "SELECT pg_backend_pid() AS pid");
    const secondPid = recovered.rows[0].pid as number;
    expect(secondPid).not.toBe(firstPid);
    expect(await countIdleInTx(SUITE_DB)).toBe(0);
  });

  it("handles concurrent read-only and allowWrite queries on the same pool without state bleed", async () => {
    const sharedKey = "it:shared";
    const roCfg: ConnectionConfig = { ...baseConfig, allowWrite: false };
    const rwCfg: ConnectionConfig = { ...baseConfig, allowWrite: true };

    const tasks = [
      queryPostgres(sharedKey, roCfg, "SHOW transaction_read_only").then((r) => ({
        kind: "ro-show",
        val: r.rows[0].transaction_read_only,
      })),
      queryPostgres(sharedKey, rwCfg, "SHOW transaction_read_only").then((r) => ({
        kind: "rw-show",
        val: r.rows[0].transaction_read_only,
      })),
      queryPostgres(sharedKey, roCfg, "INSERT INTO ro_items (name) VALUES ('ro-bad-1')")
        .then(() => ({ kind: "ro-write", ok: true, code: "" }))
        .catch((e: { code?: string }) => ({ kind: "ro-write", ok: false, code: e.code ?? "" })),
      queryPostgres(sharedKey, rwCfg, "INSERT INTO ro_items (name) VALUES ('rw-good-1') RETURNING name").then(
        (r) => ({ kind: "rw-write", val: r.rows[0].name }),
      ),
      queryPostgres(sharedKey, roCfg, "SELECT pg_sleep(0.05), current_setting('transaction_read_only') AS ro").then(
        (r) => ({ kind: "ro-sleep", val: r.rows[0].ro }),
      ),
      queryPostgres(sharedKey, roCfg, "SELECT 1/0")
        .then(() => ({ kind: "ro-err", ok: true, code: "" }))
        .catch((e: { code?: string }) => ({ kind: "ro-err", ok: false, code: e.code ?? "" })),
      queryPostgres(sharedKey, roCfg, "SHOW transaction_read_only").then((r) => ({
        kind: "ro-show-2",
        val: r.rows[0].transaction_read_only,
      })),
      queryPostgres(sharedKey, rwCfg, "INSERT INTO ro_items (name) VALUES ('rw-good-2') RETURNING name").then(
        (r) => ({ kind: "rw-write-2", val: r.rows[0].name }),
      ),
      queryPostgres(sharedKey, rwCfg, "SHOW transaction_read_only").then((r) => ({
        kind: "rw-show-2",
        val: r.rows[0].transaction_read_only,
      })),
    ];

    const results = await Promise.all(tasks);
    expect(results).toEqual([
      { kind: "ro-show", val: "on" },
      { kind: "rw-show", val: "off" },
      { kind: "ro-write", ok: false, code: "25006" },
      { kind: "rw-write", val: "rw-good-1" },
      { kind: "ro-sleep", val: "on" },
      { kind: "ro-err", ok: false, code: "22012" },
      { kind: "ro-show-2", val: "on" },
      { kind: "rw-write-2", val: "rw-good-2" },
      { kind: "rw-show-2", val: "off" },
    ]);

    const rows = await snapshotRows();
    expect(rows.map((r) => r.name).sort()).toEqual(["alpha", "beta", "rw-good-1", "rw-good-2"]);
    expect(await countIdleInTx(SUITE_DB)).toBe(0);
  });
});
