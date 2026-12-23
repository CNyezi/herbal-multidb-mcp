import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@clickhouse/client";
import type { ClickHouseClient } from "@clickhouse/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_INDEX = path.resolve(__dirname, "../dist/index.js");

const TEST_PORT = process.env.HERBAL_TEST_CH_PORT ? Number(process.env.HERBAL_TEST_CH_PORT) : 0;
const TEST_HOST = process.env.HERBAL_TEST_CH_HOST ?? "127.0.0.1";
const TEST_DB = process.env.HERBAL_TEST_CH_DB ?? "herbal_ch_ro_test";
const TEST_USER = process.env.HERBAL_TEST_CH_USER ?? "herbal_test";
const TEST_PASSWORD = process.env.HERBAL_TEST_CH_PASSWORD ?? "herbal_test";
const EXPECTED_MARKER = process.env.HERBAL_TEST_CH_MARKER ?? "herbal-isolated-ch-ro-test";

const shouldRun = Boolean(TEST_PORT);

type ToolResponse = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
};

describe.skipIf(!shouldRun)("MCP query tool end-to-end against isolated ClickHouse", () => {
  const SUITE_DB = `herbal_ch_ro_test_mcp_${process.pid}`;
  const SUITE_NOPRIV_USER = `ro_nopriv_ch_${process.pid}`;
  const SUITE_TIMEOUT_USER = `ro_timeout_ch_mcp_${process.pid}`;
  const SUITE_RO1_USER = `ro_fixed1_ch_mcp_${process.pid}`;
  let adminClient: ClickHouseClient;
  let tmpHome = "";
  let client: Client;
  let transport: StdioClientTransport;

  async function callQuery(connection: string, sql: string): Promise<{ isError: boolean; text: string }> {
    const res = (await client.callTool({
      name: "query",
      arguments: { project: "isolated-ch-it", connection, sql },
    })) as ToolResponse;
    const text = res.content.map((c) => c.text ?? "").join("\n");
    return { isError: Boolean(res.isError), text };
  }

  async function snapshotEvents() {
    const rs = await adminClient.query({
      query: `SELECT id, name FROM ${SUITE_DB}.events FINAL ORDER BY id`,
      format: "JSONEachRow",
    });
    return rs.json<{ id: number; name: string }>();
  }

  beforeAll(async () => {
    if (TEST_HOST !== "127.0.0.1" && TEST_HOST !== "localhost") {
      throw new Error(`Refusing non-loopback test host: ${TEST_HOST}`);
    }
    if (TEST_DB !== "herbal_ch_ro_test") {
      throw new Error(`Refusing unexpected test database name: ${TEST_DB}`);
    }

    adminClient = createClient({
      url: `http://${TEST_HOST}:${TEST_PORT}`,
      username: TEST_USER,
      password: TEST_PASSWORD,
      database: TEST_DB,
    });

    await adminClient.command({ query: `DROP DATABASE IF EXISTS ${SUITE_DB}` });
    await adminClient.command({ query: `CREATE DATABASE ${SUITE_DB}` });
    await adminClient.command({
      query: `
        CREATE TABLE ${SUITE_DB}.ro_guard_marker (marker String)
        ENGINE = MergeTree() ORDER BY marker
      `,
    });
    await adminClient.command({
      query: `INSERT INTO ${SUITE_DB}.ro_guard_marker VALUES ('${EXPECTED_MARKER}')`,
    });
    await adminClient.command({
      query: `
        CREATE TABLE ${SUITE_DB}.events (
          id UInt32,
          name String,
          tags Array(String)
        ) ENGINE = ReplacingMergeTree() ORDER BY id
      `,
    });
    await adminClient.command({
      query: `
        INSERT INTO ${SUITE_DB}.events VALUES
          (1, 'root', ['admin', 'core']),
          (2, 'ops', ['infra']),
          (3, 'viewer', ['read'])
      `,
    });

    await adminClient.command({ query: `DROP USER IF EXISTS ${SUITE_NOPRIV_USER}` });
    await adminClient.command({
      query: `
        CREATE USER ${SUITE_NOPRIV_USER}
        IDENTIFIED WITH plaintext_password BY 'ro_nopriv_pass'
      `,
    });
    await adminClient.command({
      query: `GRANT SELECT ON ${SUITE_DB}.* TO ${SUITE_NOPRIV_USER}`,
    });

    await adminClient.command({ query: `DROP USER IF EXISTS ${SUITE_TIMEOUT_USER}` });
    await adminClient.command({
      query: `
        CREATE USER ${SUITE_TIMEOUT_USER}
        IDENTIFIED WITH plaintext_password BY 'ro_timeout_pass'
        SETTINGS max_execution_time = 0.2
      `,
    });
    await adminClient.command({
      query: `GRANT SELECT ON ${SUITE_DB}.* TO ${SUITE_TIMEOUT_USER}`,
    });
    await adminClient.command({
      query: `GRANT SELECT ON system.numbers TO ${SUITE_TIMEOUT_USER}`,
    });

    await adminClient.command({ query: `DROP USER IF EXISTS ${SUITE_RO1_USER}` });
    await adminClient.command({
      query: `
        CREATE USER ${SUITE_RO1_USER}
        IDENTIFIED WITH plaintext_password BY 'ro_fixed1_pass'
        SETTINGS readonly = 1 READONLY
      `,
    });
    await adminClient.command({
      query: `GRANT SELECT ON ${SUITE_DB}.* TO ${SUITE_RO1_USER}`,
    });

    tmpHome = mkdtempSync(path.join(os.tmpdir(), "herbal-mcp-ch-it-"));
    const cfgDir = path.join(tmpHome, ".config", "db-mcp");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      path.join(cfgDir, "config.yaml"),
      `projects:
  isolated-ch-it:
    connections:
      ro-ch:
        type: clickhouse
        host: ${TEST_HOST}
        port: ${TEST_PORT}
        database: ${SUITE_DB}
        user: ${TEST_USER}
        password: ${TEST_PASSWORD}
        allowWrite: false
      rw-ch:
        type: clickhouse
        host: ${TEST_HOST}
        port: ${TEST_PORT}
        database: ${SUITE_DB}
        user: ${TEST_USER}
        password: ${TEST_PASSWORD}
        allowWrite: true
      nopriv-ch:
        type: clickhouse
        host: ${TEST_HOST}
        port: ${TEST_PORT}
        database: ${SUITE_DB}
        user: ${SUITE_NOPRIV_USER}
        password: ro_nopriv_pass
        allowWrite: false
      timeout-ch:
        type: clickhouse
        host: ${TEST_HOST}
        port: ${TEST_PORT}
        database: ${SUITE_DB}
        user: ${SUITE_TIMEOUT_USER}
        password: ro_timeout_pass
        allowWrite: false
      ro1-ch:
        type: clickhouse
        host: ${TEST_HOST}
        port: ${TEST_PORT}
        database: ${SUITE_DB}
        user: ${SUITE_RO1_USER}
        password: ro_fixed1_pass
        allowWrite: false
`,
      { mode: 0o600 },
    );

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_INDEX],
      env: { ...process.env, HOME: tmpHome } as Record<string, string>,
    });
    client = new Client({ name: "herbal-mcp-ch-it-client", version: "0.0.1" });
    await client.connect(transport);
  });

  afterAll(async () => {
    await client?.close();
    await transport?.close();
    try {
      if (adminClient) {
        await adminClient.command({ query: `DROP DATABASE IF EXISTS ${SUITE_DB}` });
        await adminClient.command({ query: `DROP USER IF EXISTS ${SUITE_NOPRIV_USER}` });
        await adminClient.command({ query: `DROP USER IF EXISTS ${SUITE_TIMEOUT_USER}` });
        await adminClient.command({ query: `DROP USER IF EXISTS ${SUITE_RO1_USER}` });
        await adminClient.close();
      }
    } finally {
      if (tmpHome) {
        rmSync(tmpHome, { recursive: true, force: true });
      }
    }
  });

  it("executes SELECT, WITH, FINAL, PREWHERE, ARRAY JOIN, SHOW, DESCRIBE, EXISTS, and system/settings views", async () => {
    const marker = await callQuery("ro-ch", "SELECT marker FROM ro_guard_marker");
    expect(marker.isError).toBe(false);
    expect(JSON.parse(marker.text).rows).toEqual([{ marker: EXPECTED_MARKER }]);

    const withRes = await callQuery(
      "ro-ch",
      "WITH c AS (SELECT id FROM events) SELECT count() AS n FROM c",
    );
    expect(withRes.isError).toBe(false);
    expect(Number(JSON.parse(withRes.text).rows[0].n)).toBe(3);

    const finalPrewhere = await callQuery(
      "ro-ch",
      "SELECT id, name FROM events FINAL PREWHERE id >= 2 ORDER BY id",
    );
    expect(finalPrewhere.isError).toBe(false);
    expect(JSON.parse(finalPrewhere.text).rows).toEqual([
      { id: 2, name: "ops" },
      { id: 3, name: "viewer" },
    ]);

    const arrayJoin = await callQuery(
      "ro-ch",
      "SELECT id, tag FROM events ARRAY JOIN tags AS tag ORDER BY id, tag",
    );
    expect(arrayJoin.isError).toBe(false);
    expect(JSON.parse(arrayJoin.text).rows).toEqual([
      { id: 1, tag: "admin" },
      { id: 1, tag: "core" },
      { id: 2, tag: "infra" },
      { id: 3, tag: "read" },
    ]);

    const procList = await callQuery("ro-ch", "SHOW PROCESSLIST");
    expect(procList.isError, procList.text).toBe(false);
    expect(Array.isArray(JSON.parse(procList.text).rows)).toBe(true);

    // Bare SHOW SETTINGS & SHOW CHANGED SETTINGS (mixed case, newlines, comments, trailing ';')
    for (const sql of [
      "SHOW SETTINGS",
      "  show\n\tSETTINGS ; ",
      "SHOW CHANGED SETTINGS",
      "/* c */ show\nchanged\tsettings; -- tail",
    ]) {
      const res = await callQuery("ro-ch", sql);
      expect(res.isError, `${sql}: ${res.text}`).toBe(false);
      const rows = JSON.parse(res.text).rows as Array<{ name: string; value: string }>;
      expect(rows.length, sql).toBeGreaterThan(0);
      const roRow = rows.find((r) => r.name === "readonly");
      expect(roRow?.value, sql).toBe("2");
    }

    // Parenthesized queries and per-query SETTINGS under readonly=2
    const parenUnion = await callQuery("ro-ch", "(SELECT 1 AS v) UNION ALL (SELECT 2 AS v)");
    expect(parenUnion.isError, parenUnion.text).toBe(false);
    expect(JSON.parse(parenUnion.text).rows).toHaveLength(2);

    const withThreads = await callQuery("ro-ch", "SELECT 1 AS ok SETTINGS max_threads = 1");
    expect(withThreads.isError, withThreads.text).toBe(false);
    expect(JSON.parse(withThreads.text).rows).toEqual([{ ok: 1 }]);

    const withExecTime = await callQuery("ro-ch", "SELECT 1 AS ok SETTINGS max_execution_time = 5");
    expect(withExecTime.isError, withExecTime.text).toBe(false);
    expect(JSON.parse(withExecTime.text).rows).toEqual([{ ok: 1 }]);

    // Account fixed at readonly=1 still queries normally via MCP
    const ro1Select = await callQuery("ro1-ch", "SELECT count() AS n FROM events");
    expect(ro1Select.isError, ro1Select.text).toBe(false);
    expect(Number(JSON.parse(ro1Select.text).rows[0].n)).toBe(3);

    const ro1Setting = await callQuery(
      "ro1-ch",
      "SELECT value FROM system.settings WHERE name = 'readonly'",
    );
    expect(ro1Setting.isError, ro1Setting.text).toBe(false);
    expect(JSON.parse(ro1Setting.text).rows).toEqual([{ value: "1" }]);

    const ro1ShowSettings = await callQuery("ro1-ch", "SHOW SETTINGS");
    expect(ro1ShowSettings.isError, ro1ShowSettings.text).toBe(false);
    expect(JSON.parse(ro1ShowSettings.text).rows.length).toBeGreaterThan(0);

    const ro1ExplainAst = await callQuery("ro1-ch", "EXPLAIN AST SELECT 1");
    expect(ro1ExplainAst.isError, ro1ExplainAst.text).toBe(false);
    expect(JSON.parse(ro1ExplainAst.text).rows.length).toBeGreaterThan(0);

    for (const sql of [
      "SHOW TABLES",
      "SHOW DATABASES",
      "SHOW CREATE TABLE events",
      "SHOW SETTINGS LIKE '%'",
      "SHOW SETTINGS LIKE 'readonly'",
      "SHOW CHANGED SETTINGS LIKE '%'",
      "DESCRIBE TABLE events",
      "DESC events",
      "EXISTS TABLE events",
      `EXISTS DATABASE ${SUITE_DB}`,
      "SELECT database, name FROM system.tables WHERE database = currentDatabase() ORDER BY name",
      "SELECT name, value FROM system.settings WHERE name = 'readonly'",
      "SELECT name FROM system.server_settings LIMIT 3",
      "SELECT query_id FROM system.processes LIMIT 3",
    ]) {
      const res = await callQuery("ro-ch", sql);
      expect(res.isError, `${sql}: ${res.text}`).toBe(false);
      expect(JSON.parse(res.text).rows.length).toBeGreaterThan(0);
    }

    const roSetting = await callQuery(
      "ro-ch",
      "SELECT value FROM system.settings WHERE name = 'readonly'",
    );
    expect(JSON.parse(roSetting.text).rows).toEqual([{ value: "2" }]);
  });

  it("executes all ClickHouse EXPLAIN types and preserves native DB permission errors", async () => {
    for (const sql of [
      "EXPLAIN SELECT * FROM events",
      "EXPLAIN AST SELECT * FROM events",
      "EXPLAIN SYNTAX SELECT * FROM events",
      "EXPLAIN QUERY TREE SELECT * FROM events",
      "EXPLAIN PLAN header = 1, actions = 1 SELECT * FROM events",
      "EXPLAIN PIPELINE SELECT * FROM events",
      "EXPLAIN ESTIMATE SELECT * FROM events",
      "EXPLAIN PLAN WITH c AS (SELECT id FROM events) SELECT count() FROM c",
      "EXPLAIN (SELECT 1) UNION ALL (SELECT 2)",
      "EXPLAIN PLAN (SELECT 1) UNION ALL (SELECT 2)",
      "EXPLAIN AST (SELECT 1) UNION ALL (SELECT 2)",
    ]) {
      const res = await callQuery("ro-ch", sql);
      expect(res.isError, `${sql}: ${res.text}`).toBe(false);
      expect(JSON.parse(res.text).rows.length).toBeGreaterThan(0);
    }

    // Native DB permission error preserved verbatim (restricted user lacks system.server_settings privilege)
    const permErr = await callQuery("nopriv-ch", "SELECT name FROM system.server_settings LIMIT 1");
    expect(permErr.isError).toBe(true);
    expect(permErr.text).not.toMatch(/^BLOCKED:/);
    expect(permErr.text).toMatch(/Not enough privileges|ACCESS_DENIED/i);
  });

  it("blocks writes (tool vs DB), SETTINGS bypass, comment-hidden writes, INTO OUTFILE, and multi-statement without residue", async () => {
    const before = await snapshotEvents();
    const settingBefore = JSON.parse(
      (await callQuery("ro-ch", "SELECT value FROM system.settings WHERE name = 'max_threads'")).text,
    ).rows[0].value as string;

    // Tool-blocked statements
    for (const sql of [
      "INSERT INTO events VALUES (4, 'bad', [])",
      "INSERT INTO events WITH 'bad' AS n SELECT 4, n, []",
      "WITH 'bad' AS n SELECT 4, n INTO OUTFILE '/tmp/herbal_ch_with_out'",
      "ALTER TABLE events UPDATE name = 'bad' WHERE id = 1",
      "ALTER TABLE events DELETE WHERE id = 1",
      "DELETE FROM events WHERE id = 1",
      "CREATE TABLE bad_tbl (id UInt32) ENGINE = Memory",
      "DROP TABLE events",
      "TRUNCATE TABLE events",
      "SET max_threads = 1",
      "SET readonly = 0",
      "SYSTEM RELOAD DICTIONARIES",
      "KILL QUERY WHERE query_id = 'nonexistent'",
      "/* comment */ INSERT INTO events VALUES (4, 'bad', [])",
      "-- comment\nDROP TABLE events",
      "SELECT * FROM events INTO OUTFILE '/tmp/herbal_ch_pwn'",
      "SELECT * FROM events INTO /* c */ OUTFILE '/tmp/herbal_ch_pwn'",
      "EXPLAIN INSERT INTO events VALUES (4, 'bad', [])",
      "EXPLAIN (INSERT INTO events VALUES (4, 'bad', []))",
      "(INSERT INTO events VALUES (4, 'bad', []))",
      "EXPLAIN EXPLAIN SELECT * FROM events",
      "SELECT 1; DROP TABLE events",
    ]) {
      const res = await callQuery("ro-ch", sql);
      expect(res.isError, sql).toBe(true);
      expect(res.text, sql).toMatch(/^BLOCKED:/);
    }

    // DB-blocked by readonly=2: WITH containing actual INSERT, and inline SETTINGS readonly=0 bypasses
    for (const sql of [
      "WITH c AS (SELECT 4 AS id, 'cte-bad' AS name, [] AS tags) INSERT INTO events SELECT * FROM c",
      "SELECT 1 SETTINGS readonly = 0",
      "WITH (SELECT 1) AS x SELECT x SETTINGS readonly = 0",
    ]) {
      const res = await callQuery("ro-ch", sql);
      expect(res.isError, sql).toBe(true);
      expect(res.text, sql).not.toMatch(/^BLOCKED:/);
      expect(res.text, sql).toMatch(/readonly mode/i);
    }

    const settingAfter = JSON.parse(
      (await callQuery("ro-ch", "SELECT value FROM system.settings WHERE name = 'max_threads'")).text,
    ).rows[0].value as string;
    expect(settingAfter).toBe(settingBefore);
    expect(await snapshotEvents()).toEqual(before);
  });

  it("recovers after query error and timeout, and keeps concurrent ro/rw isolated", async () => {
    const errRes = await callQuery("ro-ch", "SELECT * FROM missing_tbl_xyz");
    expect(errRes.isError).toBe(true);
    expect(errRes.text).not.toMatch(/^BLOCKED:/);
    expect(errRes.text).toMatch(/Unknown table|UNKNOWN_TABLE|does not exist/i);

    const afterErr = await callQuery("ro-ch", "SELECT count() AS n FROM events");
    expect(afterErr.isError).toBe(false);
    expect(Number(JSON.parse(afterErr.text).rows[0].n)).toBe(3);

    const timeoutRes = await callQuery(
      "timeout-ch",
      "SELECT count() FROM system.numbers WHERE sipHash64(number) = 0",
    );
    expect(timeoutRes.isError).toBe(true);
    expect(timeoutRes.text).toMatch(/TIMEOUT_EXCEEDED|timeout/i);

    const afterTimeout = await callQuery("timeout-ch", "SELECT count() AS n FROM events");
    expect(afterTimeout.isError).toBe(false);
    expect(Number(JSON.parse(afterTimeout.text).rows[0].n)).toBe(3);

    const concurrent = await Promise.all([
      callQuery("ro-ch", "SELECT value FROM system.settings WHERE name = 'readonly'"),
      callQuery("rw-ch", "SELECT value FROM system.settings WHERE name = 'readonly'"),
      callQuery("ro-ch", "SELECT 1 SETTINGS readonly = 0"),
      callQuery("rw-ch", "SELECT 1 AS ok"),
      callQuery("ro-ch", "SHOW TABLES"),
    ]);

    expect(JSON.parse(concurrent[0].text).rows).toEqual([{ value: "2" }]);
    expect(JSON.parse(concurrent[1].text).rows).toEqual([{ value: "0" }]);
    expect(concurrent[2].isError).toBe(true);
    expect(concurrent[2].text).toMatch(/readonly mode/i);
    expect(concurrent[3].isError).toBe(false);
    expect(concurrent[4].isError).toBe(false);

    const after = await snapshotEvents();
    expect(after.map((r) => r.name)).toEqual(["root", "ops", "viewer"]);
  });
});
