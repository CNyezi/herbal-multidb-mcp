import { createClient } from "@clickhouse/client";
import type { ClickHouseClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConnectionConfig } from "../src/types.js";
import {
  closeClickHousePools,
  describeTableClickHouse,
  listTablesClickHouse,
  queryClickHouse,
} from "../src/drivers/clickhouse.js";

const TEST_PORT = process.env.HERBAL_TEST_CH_PORT ? Number(process.env.HERBAL_TEST_CH_PORT) : 0;
const TEST_HOST = process.env.HERBAL_TEST_CH_HOST ?? "127.0.0.1";
const TEST_DB = process.env.HERBAL_TEST_CH_DB ?? "herbal_ch_ro_test";
const TEST_USER = process.env.HERBAL_TEST_CH_USER ?? "herbal_test";
const TEST_PASSWORD = process.env.HERBAL_TEST_CH_PASSWORD ?? "herbal_test";
const EXPECTED_MARKER = process.env.HERBAL_TEST_CH_MARKER ?? "herbal-isolated-ch-ro-test";

const shouldRun = Boolean(TEST_PORT);

describe.skipIf(!shouldRun)("clickhouse real isolated DB read-only guard", () => {
  const SUITE_DB = `herbal_ch_ro_test_driver_${process.pid}`;
  const SUITE_TIMEOUT_USER = `ro_timeout_ch_${process.pid}`;
  const SUITE_RO1_USER = `ro_fixed1_ch_${process.pid}`;
  const SUITE_RO1_CONST_USER = `ro_fixed1_const_ch_${process.pid}`;
  let adminClient: ClickHouseClient;

  const baseConfig: ConnectionConfig = {
    type: "clickhouse",
    host: TEST_HOST,
    port: TEST_PORT,
    database: SUITE_DB,
    user: TEST_USER,
    password: TEST_PASSWORD,
  };

  const timeoutConfig: ConnectionConfig = {
    ...baseConfig,
    user: SUITE_TIMEOUT_USER,
    password: "ro_timeout_pass",
  };

  const ro1Config: ConnectionConfig = {
    ...baseConfig,
    user: SUITE_RO1_USER,
    password: "ro_fixed1_pass",
  };

  const ro1ConstConfig: ConnectionConfig = {
    ...baseConfig,
    user: SUITE_RO1_CONST_USER,
    password: "ro_fixed1_pass",
  };

  async function snapshotRows() {
    const rs = await adminClient.query({
      query: `SELECT id, name FROM ${SUITE_DB}.ro_events FINAL ORDER BY id`,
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
        CREATE TABLE ${SUITE_DB}.ro_events (
          id UInt32,
          name String,
          tags Array(String)
        ) ENGINE = ReplacingMergeTree() ORDER BY id
      `,
    });
    await adminClient.command({
      query: `
        INSERT INTO ${SUITE_DB}.ro_events VALUES
          (1, 'alpha', ['a', 'b']),
          (2, 'beta', ['c'])
      `,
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
        SETTINGS readonly = 1
      `,
    });
    await adminClient.command({
      query: `GRANT SELECT ON ${SUITE_DB}.* TO ${SUITE_RO1_USER}`,
    });

    await adminClient.command({ query: `DROP USER IF EXISTS ${SUITE_RO1_CONST_USER}` });
    await adminClient.command({
      query: `
        CREATE USER ${SUITE_RO1_CONST_USER}
        IDENTIFIED WITH plaintext_password BY 'ro_fixed1_pass'
        SETTINGS readonly = 1 CONST
      `,
    });
    await adminClient.command({
      query: `GRANT SELECT ON ${SUITE_DB}.* TO ${SUITE_RO1_CONST_USER}`,
    });
  });

  afterAll(async () => {
    await closeClickHousePools();
    if (adminClient) {
      await adminClient.command({ query: `DROP DATABASE IF EXISTS ${SUITE_DB}` });
      await adminClient.command({ query: `DROP USER IF EXISTS ${SUITE_TIMEOUT_USER}` });
      await adminClient.command({ query: `DROP USER IF EXISTS ${SUITE_RO1_USER}` });
      await adminClient.command({ query: `DROP USER IF EXISTS ${SUITE_RO1_CONST_USER}` });
      await adminClient.close();
    }
  });

  it("reads synthetic data, lists tables, describes tables, reports readonly=2, and supports fixed readonly=1 accounts", async () => {
    const marker = await queryClickHouse(
      "it:ch-ro",
      baseConfig,
      "SELECT marker FROM ro_guard_marker",
    );
    expect(marker.rows).toEqual([{ marker: EXPECTED_MARKER }]);

    const ro = await queryClickHouse(
      "it:ch-ro",
      baseConfig,
      "SELECT value FROM system.settings WHERE name = 'readonly'",
    );
    expect(ro.rows).toEqual([{ value: "2" }]);

    // Per-query SETTINGS work under readonly=2
    const withThreads = await queryClickHouse(
      "it:ch-ro",
      baseConfig,
      "SELECT 1 AS ok SETTINGS max_threads = 1",
    );
    expect(withThreads.rows).toEqual([{ ok: 1 }]);
    const withTimeout = await queryClickHouse(
      "it:ch-ro",
      baseConfig,
      "SELECT 1 AS ok SETTINGS max_execution_time = 5",
    );
    expect(withTimeout.rows).toEqual([{ ok: 1 }]);

    const tables = await listTablesClickHouse("it:ch-ro", baseConfig);
    expect(tables).toContain("ro_events");

    const desc = await describeTableClickHouse("it:ch-ro", baseConfig, "ro_events");
    expect(desc.rows.map((r) => r.name)).toEqual(["id", "name", "tags"]);

    // Accounts fixed at readonly=1 (plain and CONST) fall back cleanly and still read normally
    for (const [key, cfg] of [
      ["it:ch-ro1", ro1Config],
      ["it:ch-ro1-const", ro1ConstConfig],
    ] as const) {
      const m = await queryClickHouse(key, cfg, "SELECT marker FROM ro_guard_marker");
      expect(m.rows, key).toEqual([{ marker: EXPECTED_MARKER }]);
      const roVal = await queryClickHouse(
        key,
        cfg,
        "SELECT value FROM system.settings WHERE name = 'readonly'",
      );
      expect(roVal.rows, key).toEqual([{ value: "1" }]);
      const roTables = await listTablesClickHouse(key, cfg);
      expect(roTables, key).toContain("ro_events");
    }
  });

  it("enforces readonly=2 against writes and inline SETTINGS readonly=0 without changing data", async () => {
    const before = await snapshotRows();

    for (const sql of [
      "INSERT INTO ro_events VALUES (3, 'bad', [])",
      "WITH c AS (SELECT 3 AS id, 'cte-bad' AS name, [] AS tags) INSERT INTO ro_events SELECT * FROM c",
      "INSERT INTO ro_events WITH 'bad' AS n SELECT 3, n, []",
      "CREATE TABLE bad_t (id UInt32) ENGINE = Memory",
      "DROP TABLE ro_events",
      "ALTER TABLE ro_events DELETE WHERE id = 1",
      "SELECT 1 SETTINGS readonly = 0",
      "INSERT INTO ro_events SETTINGS readonly = 0 VALUES (3, 'bad', [])",
    ]) {
      await expect(queryClickHouse("it:ch-ro", baseConfig, sql)).rejects.toMatchObject({
        code: "164",
      });
    }

    expect(await snapshotRows()).toEqual(before);
  });

  it("recovers cleanly after query error and max_execution_time timeout", async () => {
    await expect(
      queryClickHouse("it:ch-ro", baseConfig, "SELECT * FROM nonexistent_table_xyz"),
    ).rejects.toThrow(/Unknown table|UNKNOWN_TABLE|does not exist/i);

    const afterErr = await queryClickHouse(
      "it:ch-ro",
      baseConfig,
      "SELECT count() AS n FROM ro_events",
    );
    expect(Number(afterErr.rows[0].n)).toBe(2);

    await expect(
      queryClickHouse(
        "it:ch-timeout",
        timeoutConfig,
        "SELECT count() FROM system.numbers WHERE sipHash64(number) = 0",
      ),
    ).rejects.toThrow(/TIMEOUT_EXCEEDED|timeout/i);

    const afterTimeout = await queryClickHouse(
      "it:ch-timeout",
      timeoutConfig,
      "SELECT count() AS n FROM ro_events",
    );
    expect(Number(afterTimeout.rows[0].n)).toBe(2);
  });

  it("handles concurrent read-only and allowWrite queries without cross-talk", async () => {
    const roCfg: ConnectionConfig = { ...baseConfig, allowWrite: false };
    const rwCfg: ConnectionConfig = { ...baseConfig, allowWrite: true };

    const results = await Promise.all([
      queryClickHouse("it:ch-shared-ro", roCfg, "SELECT value FROM system.settings WHERE name = 'readonly'").then(
        (r) => ({ kind: "ro-setting", val: String(r.rows[0].value) }),
      ),
      queryClickHouse("it:ch-shared-rw", rwCfg, "SELECT value FROM system.settings WHERE name = 'readonly'").then(
        (r) => ({ kind: "rw-setting", val: String(r.rows[0].value) }),
      ),
      queryClickHouse("it:ch-shared-ro", roCfg, "INSERT INTO ro_events VALUES (99, 'ro-bad', [])")
        .then(() => ({ kind: "ro-write", ok: true, code: "" }))
        .catch((e: { code?: string }) => ({ kind: "ro-write", ok: false, code: String(e.code ?? "") })),
      queryClickHouse("it:ch-shared-rw", rwCfg, "SELECT 1 AS ok SETTINGS max_threads = 1").then(
        () => ({ kind: "rw-settings", ok: true }),
      ),
      queryClickHouse("it:ch-shared-ro", roCfg, "SELECT count() AS n FROM ro_events").then(() => ({
        kind: "ro-count",
        ok: true,
      })),
    ]);

    expect(results).toEqual([
      { kind: "ro-setting", val: "2" },
      { kind: "rw-setting", val: "0" },
      { kind: "ro-write", ok: false, code: "164" },
      { kind: "rw-settings", ok: true },
      { kind: "ro-count", ok: true },
    ]);

    const rows = await snapshotRows();
    expect(rows.map((r) => r.name)).toEqual(["alpha", "beta"]);
  });
});
