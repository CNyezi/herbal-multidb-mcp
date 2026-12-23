import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_INDEX = path.resolve(__dirname, "../dist/index.js");

const TEST_PORT = process.env.HERBAL_TEST_PG_PORT ? Number(process.env.HERBAL_TEST_PG_PORT) : 0;
const TEST_HOST = process.env.HERBAL_TEST_PG_HOST ?? "127.0.0.1";
const TEST_DB = process.env.HERBAL_TEST_PG_DB ?? "herbal_pg_ro_test";
const TEST_USER = process.env.HERBAL_TEST_PG_USER ?? "herbal_test";
const TEST_PASSWORD = process.env.HERBAL_TEST_PG_PASSWORD ?? "herbal_test";
const EXPECTED_MARKER = process.env.HERBAL_TEST_PG_MARKER ?? "herbal-isolated-ro-test";

const shouldRun = Boolean(TEST_PORT);

type ToolResponse = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
};

describe.skipIf(!shouldRun)("MCP query tool end-to-end against isolated PostgreSQL", () => {
  const SUITE_DB = `herbal_pg_ro_test_mcp_${process.pid}`;
  const SUITE_TIMEOUT_ROLE = `ro_timeout_mcp_${process.pid}`;
  let bootstrapPool: pg.Pool;
  let adminPool: pg.Pool;
  let tmpHome = "";
  let client: Client;
  let transport: StdioClientTransport;

  async function callQuery(connection: string, sql: string): Promise<{ isError: boolean; text: string }> {
    const res = (await client.callTool({
      name: "query",
      arguments: { project: "isolated-it", connection, sql },
    })) as ToolResponse;
    const text = res.content.map((c) => c.text ?? "").join("\n");
    return { isError: Boolean(res.isError), text };
  }

  async function snapshotRoles() {
    const res = await adminPool.query<{ id: number; name: string }>(
      "SELECT id, name FROM admin.admin_roles ORDER BY id",
    );
    return res.rows;
  }

  async function countIdleInTx(): Promise<number> {
    const res = await adminPool.query<{ n: string }>(
      `SELECT count(*)::text AS n
       FROM pg_stat_activity
       WHERE datname = $1
         AND pid <> pg_backend_pid()
         AND state LIKE 'idle in transaction%'`,
      [SUITE_DB],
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

    const idCheck = await bootstrapPool.query<{ db: string; usr: string; server_port: number }>(
      "SELECT current_database() AS db, current_user AS usr, inet_server_port() AS server_port",
    );
    expect(idCheck.rows[0].db).toBe("herbal_pg_ro_test");
    expect(idCheck.rows[0].usr).toBe(TEST_USER);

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
      CREATE SCHEMA admin;
      CREATE TABLE admin.admin_roles (
        id serial PRIMARY KEY,
        name text NOT NULL,
        meta jsonb NOT NULL DEFAULT '{}'::jsonb,
        "interval" text NOT NULL DEFAULT '1d',
        "rows" integer NOT NULL DEFAULT 0
      );
      INSERT INTO admin.admin_roles (name, meta, "interval", "rows") VALUES
        ('root', '{"role":"admin","active":true}'::jsonb, '1h', 10),
        ('ops', '{"role":"ops","active":true}'::jsonb, '1d', 20),
        ('viewer', '{"active":false}'::jsonb, '7d', 30);
      CREATE TABLE ro_guard_marker (marker text PRIMARY KEY);
      INSERT INTO ro_guard_marker (marker) VALUES ('${EXPECTED_MARKER}');
      CREATE FUNCTION admin.insert_role_fn(p_name text) RETURNS integer
      LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO admin.admin_roles (name) VALUES (p_name);
        RETURN 1;
      END;
      $$;
      DROP ROLE IF EXISTS "${SUITE_TIMEOUT_ROLE}";
      CREATE ROLE "${SUITE_TIMEOUT_ROLE}" LOGIN PASSWORD 'ro_timeout_pass';
      GRANT USAGE ON SCHEMA admin, public TO "${SUITE_TIMEOUT_ROLE}";
      GRANT SELECT ON admin.admin_roles, ro_guard_marker TO "${SUITE_TIMEOUT_ROLE}";
      ALTER ROLE "${SUITE_TIMEOUT_ROLE}" SET statement_timeout = '150ms';
    `);

    tmpHome = mkdtempSync(path.join(os.tmpdir(), "herbal-mcp-it-"));
    const cfgDir = path.join(tmpHome, ".config", "db-mcp");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      path.join(cfgDir, "config.yaml"),
      `projects:
  isolated-it:
    connections:
      ro-pg:
        type: postgres
        host: ${TEST_HOST}
        port: ${TEST_PORT}
        database: ${SUITE_DB}
        user: ${TEST_USER}
        password: ${TEST_PASSWORD}
        allowWrite: false
      rw-pg:
        type: postgres
        host: ${TEST_HOST}
        port: ${TEST_PORT}
        database: ${SUITE_DB}
        user: ${TEST_USER}
        password: ${TEST_PASSWORD}
        allowWrite: true
      timeout-pg:
        type: postgres
        host: ${TEST_HOST}
        port: ${TEST_PORT}
        database: ${SUITE_DB}
        user: ${SUITE_TIMEOUT_ROLE}
        password: ro_timeout_pass
        allowWrite: false
`,
      { mode: 0o600 },
    );

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_INDEX],
      env: { ...process.env, HOME: tmpHome } as Record<string, string>,
    });
    client = new Client({ name: "herbal-mcp-it-client", version: "0.0.1" });
    await client.connect(transport);
  });

  afterAll(async () => {
    await client?.close();
    await transport?.close();
    let remainingIdleInTx = 0;
    try {
      if (adminPool) {
        remainingIdleInTx = await countIdleInTx();
        await adminPool.end();
      }
    } finally {
      if (bootstrapPool) {
        await bootstrapPool.query(`DROP DATABASE IF EXISTS "${SUITE_DB}"`);
        await bootstrapPool.query(`DROP ROLE IF EXISTS "${SUITE_TIMEOUT_ROLE}"`);
        await bootstrapPool.end();
      }
      if (tmpHome) {
        rmSync(tmpHome, { recursive: true, force: true });
      }
    }
    expect(remainingIdleInTx).toBe(0);
  });

  it("executes now()::date, AT TIME ZONE UTC, and count(*) FILTER (WHERE ...) via query tool", async () => {
    const marker = await callQuery("ro-pg", "SELECT marker FROM ro_guard_marker");
    expect(marker.isError).toBe(false);
    expect(JSON.parse(marker.text).rows).toEqual([{ marker: EXPECTED_MARKER }]);

    const castDate = await callQuery("ro-pg", "SELECT now()::date AS d");
    expect(castDate.isError).toBe(false);
    const castRows = JSON.parse(castDate.text).rows;
    expect(castRows).toHaveLength(1);
    expect(String(castRows[0].d)).toMatch(/^\d{4}-\d{2}-\d{2}/);

    const tz = await callQuery("ro-pg", "SELECT now() AT TIME ZONE 'UTC' AS d");
    expect(tz.isError).toBe(false);
    const tzRows = JSON.parse(tz.text).rows;
    expect(tzRows).toHaveLength(1);
    expect(tzRows[0].d).toBeTruthy();

    const filtered = await callQuery(
      "ro-pg",
      "SELECT count(*) FILTER (WHERE id > 1) AS n FROM admin.admin_roles",
    );
    expect(filtered.isError).toBe(false);
    expect(JSON.parse(filtered.text).rows).toEqual([{ n: "2" }]);

    const aggOrder = await callQuery(
      "ro-pg",
      "SELECT string_agg(name, ',' ORDER BY id) AS names FROM admin.admin_roles",
    );
    expect(aggOrder.isError).toBe(false);
    expect(JSON.parse(aggOrder.text).rows).toEqual([{ names: "root,ops,viewer" }]);
  });

  it("executes existing valid WITH, CASE, date, count DISTINCT, jsonb ? / @>, interval and rows", async () => {
    const withRes = await callQuery(
      "ro-pg",
      "WITH c AS (SELECT id FROM admin.admin_roles) SELECT count(*)::int AS n FROM c",
    );
    expect(withRes.isError).toBe(false);
    expect(JSON.parse(withRes.text).rows).toEqual([{ n: 3 }]);

    const caseRes = await callQuery(
      "ro-pg",
      "SELECT id, CASE WHEN id > 1 THEN 'hi' ELSE 'lo' END AS grp FROM admin.admin_roles ORDER BY id",
    );
    expect(caseRes.isError).toBe(false);
    expect(JSON.parse(caseRes.text).rows).toEqual([
      { id: 1, grp: "lo" },
      { id: 2, grp: "hi" },
      { id: 3, grp: "hi" },
    ]);

    const dateRes = await callQuery("ro-pg", "SELECT date '2026-01-01' AS d");
    expect(dateRes.isError).toBe(false);
    // node-pg deserializes DATE into a local-midnight JS Date, so check text form explicitly too
    expect(JSON.parse(dateRes.text).rows[0].d).toBe(new Date(2026, 0, 1).toISOString());

    const dateTextRes = await callQuery("ro-pg", "SELECT (date '2026-01-01')::text AS d");
    expect(dateTextRes.isError).toBe(false);
    expect(JSON.parse(dateTextRes.text).rows).toEqual([{ d: "2026-01-01" }]);

    const distinctRes = await callQuery(
      "ro-pg",
      "SELECT count(DISTINCT id)::int AS n FROM admin.admin_roles",
    );
    expect(distinctRes.isError).toBe(false);
    expect(JSON.parse(distinctRes.text).rows).toEqual([{ n: 3 }]);

    const jsonQRes = await callQuery(
      "ro-pg",
      "SELECT id, meta ? 'role' AS has_role FROM admin.admin_roles ORDER BY id",
    );
    expect(jsonQRes.isError).toBe(false);
    expect(JSON.parse(jsonQRes.text).rows).toEqual([
      { id: 1, has_role: true },
      { id: 2, has_role: true },
      { id: 3, has_role: false },
    ]);

    const jsonContainsCast = await callQuery(
      "ro-pg",
      "SELECT id FROM admin.admin_roles WHERE meta @> '{\"role\":\"admin\"}'::jsonb",
    );
    expect(jsonContainsCast.isError).toBe(false);
    expect(JSON.parse(jsonContainsCast.text).rows).toEqual([{ id: 1 }]);

    const jsonContainsPlain = await callQuery(
      "ro-pg",
      "SELECT id FROM admin.admin_roles WHERE meta @> '{\"role\":\"admin\"}'",
    );
    expect(jsonContainsPlain.isError).toBe(false);
    expect(JSON.parse(jsonContainsPlain.text).rows).toEqual([{ id: 1 }]);

    const reservedCols = await callQuery(
      "ro-pg",
      "SELECT id, interval, rows FROM admin.admin_roles ORDER BY id",
    );
    expect(reservedCols.isError).toBe(false);
    expect(JSON.parse(reservedCols.text).rows).toEqual([
      { id: 1, interval: "1h", rows: 10 },
      { id: 2, interval: "1d", rows: 20 },
      { id: 3, interval: "7d", rows: 30 },
    ]);
  });

  it("executes all PG EXPLAIN options (incl. JSON, ANALYZE, plain DML) and blocks invalid EXPLAIN forms", async () => {
    const before = await snapshotRoles();

    // Plain EXPLAIN
    const plan = await callQuery("ro-pg", "EXPLAIN SELECT * FROM admin.admin_roles");
    expect(plan.isError).toBe(false);
    const parsedPlan = JSON.parse(plan.text) as { columns: string[]; rows: Array<Record<string, unknown>> };
    expect(parsedPlan.columns).toEqual(["QUERY PLAN"]);
    expect(parsedPlan.rows.length).toBeGreaterThan(0);

    // Lowercase + multiline + FILTER
    const planLower = await callQuery(
      "ro-pg",
      "  explain\n\tSELECT count(*) FILTER (WHERE id > 1) AS n FROM admin.admin_roles",
    );
    expect(planLower.isError).toBe(false);
    expect(JSON.parse(planLower.text).columns).toEqual(["QUERY PLAN"]);

    // EXPLAIN ANALYZE, VERBOSE, ANALYZE VERBOSE
    const planAnalyze = await callQuery("ro-pg", "EXPLAIN ANALYZE SELECT * FROM admin.admin_roles");
    expect(planAnalyze.isError).toBe(false);
    expect(planAnalyze.text).toMatch(/Execution Time/i);

    const planVerbose = await callQuery("ro-pg", "EXPLAIN VERBOSE SELECT * FROM admin.admin_roles");
    expect(planVerbose.isError).toBe(false);
    expect(planVerbose.text).toMatch(/Output:/i);

    const planAnalyzeVerbose = await callQuery(
      "ro-pg",
      "EXPLAIN ANALYZE VERBOSE SELECT * FROM admin.admin_roles",
    );
    expect(planAnalyzeVerbose.isError).toBe(false);
    expect(planAnalyzeVerbose.text).toMatch(/Execution Time/i);
    expect(planAnalyzeVerbose.text).toMatch(/Output:/i);

    // EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) — verify valid JSON plan structure
    const planJson = await callQuery(
      "ro-pg",
      "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT * FROM admin.admin_roles",
    );
    expect(planJson.isError).toBe(false);
    const jsonRows = JSON.parse(planJson.text).rows as Array<{ "QUERY PLAN": unknown }>;
    const rawPlan = jsonRows[0]["QUERY PLAN"];
    const planDoc = (typeof rawPlan === "string" ? JSON.parse(rawPlan) : rawPlan) as Array<
      Record<string, unknown>
    >;
    expect(Array.isArray(planDoc)).toBe(true);
    expect(planDoc[0]).toHaveProperty("Plan");
    expect(planDoc[0]).toHaveProperty("Execution Time");

    // Mixed case, newlines, ON/OFF/TRUE/FALSE, extended PG 17 options
    const planFullOpts = await callQuery(
      "ro-pg",
      `eXpLaIn
        (AnAlYzE oN, vErBoSe OfF, cOsTs TrUe, tImInG fAlSe,
         sUmMaRy TrUe, bUfFeRs On, sEtTiNgS oN, wAl OfF,
         mEmOrY oN, sErIaLiZe NoNe, fOrMaT jSoN)
      SELECT * FROM admin.admin_roles`,
    );
    expect(planFullOpts.isError).toBe(false);
    const fullRows = JSON.parse(planFullOpts.text).rows as Array<{ "QUERY PLAN": unknown }>;
    const fullDoc = (
      typeof fullRows[0]["QUERY PLAN"] === "string"
        ? JSON.parse(fullRows[0]["QUERY PLAN"])
        : fullRows[0]["QUERY PLAN"]
    ) as Array<Record<string, unknown>>;
    expect(fullDoc[0]).toHaveProperty("Plan");

    // GENERIC_PLAN option
    const planGeneric = await callQuery(
      "ro-pg",
      "EXPLAIN (GENERIC_PLAN TRUE) SELECT * FROM admin.admin_roles",
    );
    expect(planGeneric.isError).toBe(false);
    expect(JSON.parse(planGeneric.text).columns).toEqual(["QUERY PLAN"]);

    // Plain EXPLAIN with INSERT / UPDATE / DELETE returns plan without executing writes
    for (const sql of [
      "EXPLAIN INSERT INTO admin.admin_roles (name) VALUES ('plan-only')",
      "EXPLAIN UPDATE admin.admin_roles SET name = 'plan-only' WHERE id = 1",
      "EXPLAIN DELETE FROM admin.admin_roles WHERE id = 1",
      "EXPLAIN (ANALYZE FALSE) INSERT INTO admin.admin_roles (name) VALUES ('plan-only')",
    ]) {
      const res = await callQuery("ro-pg", sql);
      expect(res.isError, sql).toBe(false);
      expect(JSON.parse(res.text).columns).toEqual(["QUERY PLAN"]);
    }

    // Tool-blocked: EXPLAIN ANALYZE with INSERT / UPDATE / DELETE / CREATE TABLE AS
    for (const sql of [
      "EXPLAIN ANALYZE INSERT INTO admin.admin_roles (name) VALUES ('bad')",
      "EXPLAIN ANALYZE UPDATE admin.admin_roles SET name = 'bad' WHERE id = 1",
      "EXPLAIN ANALYZE DELETE FROM admin.admin_roles WHERE id = 1",
      "EXPLAIN ANALYZE CREATE TABLE t_copy AS SELECT * FROM admin.admin_roles",
      "EXPLAIN (ANALYZE ON) DELETE FROM admin.admin_roles WHERE id = 1",
    ]) {
      const res = await callQuery("ro-pg", sql);
      expect(res.isError, sql).toBe(true);
      expect(res.text, sql).toMatch(/^BLOCKED: Statement type /);
    }

    // Tool-blocked: nested EXPLAIN, malformed prefixes, unknown command
    for (const sql of [
      "EXPLAIN EXPLAIN SELECT * FROM admin.admin_roles",
      "EXPLAIN (ANALYZE) EXPLAIN SELECT * FROM admin.admin_roles",
      "EXPLAIN () SELECT 1",
      "EXPLAIN (ANALYZE BUFFERS) SELECT 1",
      "EXPLAIN (UNKNOWN_OPT) SELECT 1",
      "EXPLAIN VERBOSE ANALYZE SELECT 1",
      "FROBNICATE TABLE admin.admin_roles",
    ]) {
      const res = await callQuery("ro-pg", sql);
      expect(res.isError, sql).toBe(true);
      expect(res.text, sql).toBe("BLOCKED: 看不懂这种写法，未执行");
    }

    const multi = await callQuery("ro-pg", "EXPLAIN SELECT 1; DROP TABLE admin.admin_roles");
    expect(multi.isError).toBe(true);
    expect(multi.text).toBe("BLOCKED: Multi-statement SQL is not allowed");

    expect(await snapshotRoles()).toEqual(before);
    expect(await countIdleInTx()).toBe(0);
  });

  it("executes PG VALUES, TABLE, SHOW, WITH ORDINALITY, LATERAL, pg_stat_activity, pg_locks, and config views", async () => {
    const vals = await callQuery("ro-pg", "VALUES (1, 'a'), (2, 'b')");
    expect(vals.isError).toBe(false);
    expect(JSON.parse(vals.text).rows).toEqual([
      { column1: 1, column2: "a" },
      { column1: 2, column2: "b" },
    ]);

    const tbl = await callQuery("ro-pg", "TABLE admin.admin_roles");
    expect(tbl.isError).toBe(false);
    expect(JSON.parse(tbl.text).rows).toHaveLength(3);

    const showWm = await callQuery("ro-pg", "SHOW work_mem");
    expect(showWm.isError).toBe(false);
    expect(JSON.parse(showWm.text).rows[0].work_mem).toBeTruthy();

    const showAll = await callQuery("ro-pg", "SHOW ALL");
    expect(showAll.isError).toBe(false);
    expect(JSON.parse(showAll.text).rows.length).toBeGreaterThan(50);

    const curSetting = await callQuery("ro-pg", "SELECT current_setting('work_mem') AS wm");
    expect(curSetting.isError).toBe(false);
    expect(JSON.parse(curSetting.text).rows[0].wm).toBe(JSON.parse(showWm.text).rows[0].work_mem);

    const pgSettings = await callQuery(
      "ro-pg",
      "SELECT name, setting FROM pg_settings WHERE name = 'work_mem'",
    );
    expect(pgSettings.isError).toBe(false);
    expect(JSON.parse(pgSettings.text).rows).toHaveLength(1);

    const ord = await callQuery(
      "ro-pg",
      "SELECT val, ord::int FROM unnest(ARRAY['x', 'y']) WITH ORDINALITY AS t(val, ord)",
    );
    expect(ord.isError).toBe(false);
    expect(JSON.parse(ord.text).rows).toEqual([
      { val: "x", ord: 1 },
      { val: "y", ord: 2 },
    ]);

    const lat = await callQuery(
      "ro-pg",
      "SELECT r.id, x.v FROM admin.admin_roles r, LATERAL (SELECT upper(r.name) AS v) x ORDER BY r.id",
    );
    expect(lat.isError).toBe(false);
    expect(JSON.parse(lat.text).rows).toEqual([
      { id: 1, v: "ROOT" },
      { id: 2, v: "OPS" },
      { id: 3, v: "VIEWER" },
    ]);

    const act = await callQuery(
      "ro-pg",
      "SELECT pid, state FROM pg_stat_activity WHERE datname = current_database() LIMIT 5",
    );
    expect(act.isError).toBe(false);
    expect(JSON.parse(act.text).rows.length).toBeGreaterThan(0);

    const locks = await callQuery("ro-pg", "SELECT locktype, mode FROM pg_locks LIMIT 5");
    expect(locks.isError).toBe(false);
    expect(JSON.parse(locks.text).rows.length).toBeGreaterThan(0);

    // Parenthesized queries & EXPLAIN with parenthesized queries
    const parenUnion = await callQuery("ro-pg", "(SELECT 1 AS v) UNION ALL (SELECT 2 AS v)");
    expect(parenUnion.isError, parenUnion.text).toBe(false);
    expect(JSON.parse(parenUnion.text).rows).toEqual([{ v: 1 }, { v: 2 }]);

    const expParen = await callQuery("ro-pg", "EXPLAIN (SELECT 1) UNION ALL (SELECT 2)");
    expect(expParen.isError, expParen.text).toBe(false);
    expect(JSON.parse(expParen.text).columns).toEqual(["QUERY PLAN"]);

    const expAnalyzeParen = await callQuery(
      "ro-pg",
      "EXPLAIN (ANALYZE, FORMAT JSON) (SELECT 1) UNION ALL (SELECT 2)",
    );
    expect(expAnalyzeParen.isError, expAnalyzeParen.text).toBe(false);

    const badParen = await callQuery("ro-pg", "(INSERT INTO admin.admin_roles (name) VALUES ('bad'))");
    expect(badParen.isError).toBe(true);
    expect(badParen.text).toMatch(/^BLOCKED:/);

    expect(await countIdleInTx()).toBe(0);
  });

  it("blocks writes (tool vs DB), table-writing function, comment-hidden writes, and config mutations without residue", async () => {
    const before = await snapshotRoles();
    const wmBeforeRo = JSON.parse(
      (await callQuery("ro-pg", "SELECT current_setting('work_mem') AS wm")).text,
    ).rows[0].wm as string;
    const wmBeforeAdmin = (
      await adminPool.query<{ wm: string }>("SELECT current_setting('work_mem') AS wm")
    ).rows[0].wm;

    // Tool-blocked in read-only mode
    for (const sql of [
      "INSERT INTO admin.admin_roles (name) VALUES ('bad')",
      "UPDATE admin.admin_roles SET name = 'bad' WHERE id = 1",
      "DELETE FROM admin.admin_roles WHERE id = 1",
      "/* comment */ INSERT INTO admin.admin_roles (name) VALUES ('bad')",
      "-- comment\nDELETE FROM admin.admin_roles WHERE id = 1",
      "/* outer /* inner */ */ UPDATE admin.admin_roles SET name = 'bad'",
    ]) {
      const res = await callQuery("ro-pg", sql);
      expect(res.isError, sql).toBe(true);
      expect(res.text, sql).toMatch(/^BLOCKED: Statement type /);
    }

    // Tool-blocked config mutations: SET, ALTER SYSTEM, set_config() (unqualified, schema-qualified, \v, U&"")
    for (const sql of [
      "SET work_mem = '64MB'",
      "ALTER SYSTEM SET work_mem = '64MB'",
      "SELECT set_config('work_mem', '64MB', false)",
      "SELECT pg_catalog.set_config('work_mem', '64MB', false)",
      'SELECT "pg_catalog"."set_config"(\'work_mem\', \'64MB\', false)',
      "SELECT set_config\v('work_mem', '64MB', false)",
      'SELECT U&"set\\005fconfig"(\'work_mem\', \'64MB\', false)',
      'SELECT u&"set\\+00005fconfig"(\'work_mem\', \'64MB\', false)',
      'SELECT U&"set!005fconfig" UESCAPE \'!\'(\'work_mem\', \'64MB\', false)',
    ]) {
      const res = await callQuery("ro-pg", sql);
      expect(res.isError, sql).toBe(true);
      expect(res.text, sql).toMatch(/^BLOCKED:/);
    }

    // Tool-blocked lexer-divergence multi-statement COMMIT+INSERT bypasses (rows must stay unchanged)
    for (const sql of [
      "SELECT 1 --\r; COMMIT; INSERT INTO admin.admin_roles (name) VALUES ('bypass-cr')",
      "SELECT 1 AS é$$; COMMIT; INSERT INTO admin.admin_roles (name) VALUES ('bypass-ident'); SELECT 1 AS é$$",
      "SELECT $é$'$é$; COMMIT; INSERT INTO admin.admin_roles (name) VALUES ('bypass-dollar'); --'",
    ]) {
      const res = await callQuery("ro-pg", sql);
      expect(res.isError, sql).toBe(true);
      expect(res.text, sql).toBe("BLOCKED: Multi-statement SQL is not allowed");
    }

    // Verify zero config residue on same ro-pg connection and independent adminPool
    const wmAfterRo = JSON.parse(
      (await callQuery("ro-pg", "SELECT current_setting('work_mem') AS wm")).text,
    ).rows[0].wm as string;
    const wmAfterAdmin = (
      await adminPool.query<{ wm: string }>("SELECT current_setting('work_mem') AS wm")
    ).rows[0].wm;
    expect(wmAfterRo).toBe(wmBeforeRo);
    expect(wmAfterAdmin).toBe(wmBeforeAdmin);

    // DB-blocked by BEGIN READ ONLY: writable WITH, EXPLAIN ANALYZE writable WITH,
    // table-writing function, and SELECT INTO (both unqualified and schema-qualified)
    for (const sql of [
      "WITH c AS (INSERT INTO admin.admin_roles (name) VALUES ('cte-ins') RETURNING id) SELECT * FROM c",
      "WITH c AS (UPDATE admin.admin_roles SET name = 'cte-upd' WHERE id = 1 RETURNING id) SELECT * FROM c",
      "WITH c AS (DELETE FROM admin.admin_roles WHERE id = 1 RETURNING id) SELECT * FROM c",
      "EXPLAIN ANALYZE WITH c AS (INSERT INTO admin.admin_roles (name) VALUES ('cte-exp') RETURNING id) SELECT * FROM c",
      "SELECT admin.insert_role_fn('fn-write')",
      "EXPLAIN ANALYZE SELECT admin.insert_role_fn('fn-exp-write')",
      "SELECT * INTO ro_items_copy FROM admin.admin_roles",
      "SELECT * INTO admin.admin_roles_copy FROM admin.admin_roles",
    ]) {
      const res = await callQuery("ro-pg", sql);
      expect(res.isError, sql).toBe(true);
      expect(res.text, sql).toMatch(/read-only transaction/i);
    }

    const copyTbl = await adminPool.query<{ tbl1: string | null; tbl2: string | null }>(
      "SELECT to_regclass('public.ro_items_copy')::text AS tbl1, to_regclass('admin.admin_roles_copy')::text AS tbl2",
    );
    expect(copyTbl.rows[0]).toEqual({ tbl1: null, tbl2: null });

    // Multi-statement blocked in both modes
    for (const conn of ["ro-pg", "rw-pg"]) {
      const res = await callQuery(conn, "SELECT 1; DROP TABLE admin.admin_roles");
      expect(res.isError).toBe(true);
      expect(res.text).toBe("BLOCKED: Multi-statement SQL is not allowed");
    }

    // DROP / TRUNCATE blocked in both modes
    for (const conn of ["ro-pg", "rw-pg"]) {
      for (const sql of [
        "DROP TABLE admin.admin_roles",
        "TRUNCATE TABLE admin.admin_roles",
      ]) {
        const res = await callQuery(conn, sql);
        expect(res.isError).toBe(true);
        expect(res.text).toMatch(/^BLOCKED:/);
      }
    }

    expect(await snapshotRoles()).toEqual(before);
    expect(await countIdleInTx()).toBe(0);
  });

  it("recovers after query error and statement_timeout, and keeps concurrent ro/rw isolated", async () => {
    const divZero = await callQuery("ro-pg", "SELECT 1/0");
    expect(divZero.isError).toBe(true);
    expect(divZero.text).toMatch(/division by zero/i);

    const afterErr = await callQuery("ro-pg", "SELECT count(*)::int AS n FROM admin.admin_roles");
    expect(afterErr.isError).toBe(false);
    expect(JSON.parse(afterErr.text).rows).toEqual([{ n: 3 }]);

    const timeoutRes = await callQuery("timeout-pg", "SELECT pg_sleep(5)");
    expect(timeoutRes.isError).toBe(true);
    expect(timeoutRes.text).toMatch(/statement timeout/i);

    const afterTimeout = await callQuery(
      "timeout-pg",
      "SELECT count(*)::int AS n FROM admin.admin_roles",
    );
    expect(afterTimeout.isError).toBe(false);
    expect(JSON.parse(afterTimeout.text).rows).toEqual([{ n: 3 }]);

    const concurrent = await Promise.all([
      callQuery("ro-pg", "SELECT current_setting('transaction_read_only') AS ro"),
      callQuery("rw-pg", "SELECT current_setting('transaction_read_only') AS ro"),
      callQuery("ro-pg", "WITH c AS (INSERT INTO admin.admin_roles (name) VALUES ('ro-cte') RETURNING id) SELECT * FROM c"),
      callQuery("rw-pg", "INSERT INTO admin.admin_roles (name) VALUES ('rw-added')"),
      callQuery("ro-pg", "SELECT count(*) FILTER (WHERE id > 1)::int AS n FROM admin.admin_roles"),
      callQuery("ro-pg", "SELECT now()::date AS d"),
      callQuery("rw-pg", "SELECT current_setting('transaction_read_only') AS ro"),
    ]);

    expect(JSON.parse(concurrent[0].text).rows).toEqual([{ ro: "on" }]);
    expect(JSON.parse(concurrent[1].text).rows).toEqual([{ ro: "off" }]);
    expect(concurrent[2].isError).toBe(true);
    expect(concurrent[2].text).toMatch(/read-only transaction/i);
    expect(concurrent[3].isError).toBe(false);
    expect(concurrent[4].isError).toBe(false);
    expect(concurrent[5].isError).toBe(false);
    expect(JSON.parse(concurrent[6].text).rows).toEqual([{ ro: "off" }]);

    const after = await snapshotRoles();
    expect(after.map((r) => r.name)).toEqual(["root", "ops", "viewer", "rw-added"]);
    expect(await countIdleInTx()).toBe(0);
  });
});
