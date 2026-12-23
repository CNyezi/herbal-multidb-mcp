import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConnectionConfig } from "../src/types.js";
import {
  closeMysqlPools,
  describeTableMysql,
  listTablesMysql,
  queryMysql,
} from "../src/drivers/mysql.js";

const TEST_PORT = process.env.HERBAL_TEST_MYSQL_PORT ? Number(process.env.HERBAL_TEST_MYSQL_PORT) : 0;
const TEST_HOST = process.env.HERBAL_TEST_MYSQL_HOST ?? "127.0.0.1";
const TEST_DB = process.env.HERBAL_TEST_MYSQL_DB ?? "herbal_mysql_ro_test";
const TEST_USER = process.env.HERBAL_TEST_MYSQL_USER ?? "root";
const TEST_PASSWORD = process.env.HERBAL_TEST_MYSQL_PASSWORD ?? "herbal_root";
const EXPECTED_MARKER = process.env.HERBAL_TEST_MYSQL_MARKER ?? "herbal-isolated-mysql-ro-test";

const shouldRun = Boolean(TEST_PORT);

describe.skipIf(!shouldRun)("mysql real isolated DB read-only guard", () => {
  const SUITE_DB = `herbal_mysql_ro_test_driver_${process.pid}`;
  let bootstrapPool: mysql.Pool;
  let adminPool: mysql.Pool;

  const baseConfig: ConnectionConfig = {
    type: "mysql",
    host: TEST_HOST,
    port: TEST_PORT,
    database: SUITE_DB,
    user: TEST_USER,
    password: TEST_PASSWORD,
  };

  async function snapshotRows() {
    const [rows] = await adminPool.query<mysql.RowDataPacket[]>(
      "SELECT id, name FROM ro_items ORDER BY id",
    );
    return rows.map((r) => ({ id: Number(r.id), name: String(r.name) }));
  }

  async function countActiveTrx(): Promise<number> {
    const [rows] = await adminPool.query<mysql.RowDataPacket[]>(
      `SELECT COUNT(*) AS n
       FROM information_schema.innodb_trx t
       JOIN information_schema.processlist p ON t.trx_mysql_thread_id = p.ID
       WHERE p.DB = ? AND p.ID <> CONNECTION_ID()`,
      [SUITE_DB],
    );
    return Number(rows[0].n);
  }

  beforeAll(async () => {
    if (TEST_HOST !== "127.0.0.1" && TEST_HOST !== "localhost") {
      throw new Error(`Refusing non-loopback test host: ${TEST_HOST}`);
    }
    if (TEST_DB !== "herbal_mysql_ro_test") {
      throw new Error(`Refusing unexpected test database name: ${TEST_DB}`);
    }

    bootstrapPool = mysql.createPool({
      host: TEST_HOST,
      port: TEST_PORT,
      database: TEST_DB,
      user: TEST_USER,
      password: TEST_PASSWORD,
      connectionLimit: 1,
      connectTimeout: 5000,
    });

    const [idRows] = await bootstrapPool.query<mysql.RowDataPacket[]>(
      "SELECT DATABASE() AS db, CURRENT_USER() AS usr",
    );
    expect(idRows[0].db).toBe("herbal_mysql_ro_test");

    await bootstrapPool.query(`DROP DATABASE IF EXISTS \`${SUITE_DB}\``);
    await bootstrapPool.query(`CREATE DATABASE \`${SUITE_DB}\``);

    adminPool = mysql.createPool({
      host: TEST_HOST,
      port: TEST_PORT,
      database: SUITE_DB,
      user: TEST_USER,
      password: TEST_PASSWORD,
      connectionLimit: 2,
      connectTimeout: 5000,
    });

    await adminPool.query(`
      CREATE TABLE ro_guard_marker (
        marker VARCHAR(128) PRIMARY KEY
      ) ENGINE=InnoDB
    `);
    await adminPool.query("INSERT INTO ro_guard_marker (marker) VALUES (?)", [EXPECTED_MARKER]);
    await adminPool.query(`
      CREATE TABLE ro_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(64) NOT NULL
      ) ENGINE=InnoDB
    `);
    await adminPool.query("INSERT INTO ro_items (name) VALUES ('alpha'), ('beta')");
    await adminPool.query(`
      CREATE FUNCTION write_item_fn(p_name VARCHAR(64)) RETURNS INT DETERMINISTIC MODIFIES SQL DATA
      BEGIN
        INSERT INTO ro_items (name) VALUES (p_name);
        RETURN 1;
      END
    `);
  });

  afterAll(async () => {
    await closeMysqlPools();
    let remainingTrx = 0;
    try {
      if (adminPool) {
        remainingTrx = await countActiveTrx();
        await adminPool.end();
      }
    } finally {
      if (bootstrapPool) {
        await bootstrapPool.query(`DROP DATABASE IF EXISTS \`${SUITE_DB}\``);
        await bootstrapPool.end();
      }
    }
    expect(remainingTrx).toBe(0);
  });

  it("reads synthetic data, lists tables, and describes tables inside read-only tx", async () => {
    const marker = await queryMysql("it:mysql-ro", baseConfig, "SELECT marker FROM ro_guard_marker");
    expect(marker.rows).toEqual([{ marker: EXPECTED_MARKER }]);

    const tables = await listTablesMysql("it:mysql-ro", baseConfig);
    expect(tables).toContain("ro_items");

    const desc = await describeTableMysql("it:mysql-ro", baseConfig, "ro_items");
    expect(desc.rows.map((r) => r.Field)).toEqual(["id", "name"]);
    expect(await countActiveTrx()).toBe(0);
  });

  it("blocks INSERT, UPDATE, DELETE, WITH writes, and writing stored function with errno 1792", async () => {
    const before = await snapshotRows();

    for (const sql of [
      "INSERT INTO ro_items (name) VALUES ('should-fail')",
      "UPDATE ro_items SET name = 'mutated' WHERE id = 1",
      "DELETE FROM ro_items WHERE id = 1",
      "WITH c AS (SELECT id FROM ro_items WHERE id = 1) UPDATE ro_items JOIN c ON ro_items.id = c.id SET ro_items.name = 'cte-upd'",
      "WITH c AS (SELECT id FROM ro_items WHERE id = 1) DELETE ro_items FROM ro_items JOIN c ON ro_items.id = c.id",
      "SELECT write_item_fn('fn-write')",
    ]) {
      await expect(queryMysql("it:mysql-ro", baseConfig, sql)).rejects.toMatchObject({
        errno: 1792,
        sqlState: "25006",
      });
    }

    expect(await snapshotRows()).toEqual(before);
    expect(await countActiveTrx()).toBe(0);
  });

  it("recovers cleanly after query error and MAX_EXECUTION_TIME timeout (3024)", async () => {
    await expect(
      queryMysql("it:mysql-ro", baseConfig, "SELECT * FROM nonexistent_table_xyz"),
    ).rejects.toMatchObject({
      errno: 1146,
    });
    const afterErr = await queryMysql("it:mysql-ro", baseConfig, "SELECT COUNT(*) AS n FROM ro_items");
    expect(Number(afterErr.rows[0].n)).toBe(2);

    await expect(
      queryMysql(
        "it:mysql-ro",
        baseConfig,
        `WITH d AS (
           SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4
           UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9
         )
         SELECT /*+ MAX_EXECUTION_TIME(100) */ COUNT(*) FROM d a, d b, d c, d e, d f, d g, d h`,
      ),
    ).rejects.toMatchObject({
      errno: 3024,
    });
    const afterTimeout = await queryMysql(
      "it:mysql-ro",
      baseConfig,
      "SELECT COUNT(*) AS n FROM ro_items",
    );
    expect(Number(afterTimeout.rows[0].n)).toBe(2);
    expect(await countActiveTrx()).toBe(0);
  });

  it("discards killed connection and succeeds on a fresh connection", async () => {
    const killKey = "it:mysql-kill";
    const idRes = await queryMysql(killKey, baseConfig, "SELECT CONNECTION_ID() AS cid");
    const firstCid = Number(idRes.rows[0].cid);

    const sleepResult = queryMysql(killKey, baseConfig, "SELECT SLEEP(5) /* herbal_kill_test */")
      .then(() => ({ ok: true as const }))
      .catch((err: unknown) => ({ ok: false as const, err }));

    let killed = false;
    for (let i = 0; i < 40; i++) {
      const [rows] = await adminPool.query<mysql.RowDataPacket[]>(
        `SELECT ID FROM information_schema.processlist
         WHERE DB = ? AND INFO LIKE '%herbal_kill_test%' AND ID <> CONNECTION_ID()`,
        [SUITE_DB],
      );
      if (rows.length > 0) {
        await adminPool.query(`KILL ${Number(rows[0].ID)}`);
        killed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(killed).toBe(true);

    const outcome = await sleepResult;
    expect(outcome.ok).toBe(false);

    const recovered = await queryMysql(killKey, baseConfig, "SELECT CONNECTION_ID() AS cid");
    const secondCid = Number(recovered.rows[0].cid);
    expect(secondCid).not.toBe(firstCid);
    expect(await countActiveTrx()).toBe(0);
  });

  it("handles concurrent read-only and allowWrite queries on the same pool without state bleed", async () => {
    const sharedKey = "it:mysql-shared";
    const roCfg: ConnectionConfig = { ...baseConfig, allowWrite: false };
    const rwCfg: ConnectionConfig = { ...baseConfig, allowWrite: true };

    const tasks = [
      queryMysql(sharedKey, roCfg, "INSERT INTO ro_items (name) VALUES ('ro-bad-1')")
        .then(() => ({ kind: "ro-write", ok: true, errno: 0 }))
        .catch((e: { errno?: number }) => ({ kind: "ro-write", ok: false, errno: e.errno ?? 0 })),
      queryMysql(sharedKey, rwCfg, "INSERT INTO ro_items (name) VALUES ('rw-good-1')").then(() => ({
        kind: "rw-write-1",
        ok: true,
      })),
      queryMysql(sharedKey, roCfg, "SELECT SLEEP(0.05), COUNT(*) AS n FROM ro_items").then(() => ({
        kind: "ro-sleep",
        ok: true,
      })),
      queryMysql(sharedKey, roCfg, "SELECT * FROM missing_tbl")
        .then(() => ({ kind: "ro-err", ok: true, errno: 0 }))
        .catch((e: { errno?: number }) => ({ kind: "ro-err", ok: false, errno: e.errno ?? 0 })),
      queryMysql(sharedKey, rwCfg, "INSERT INTO ro_items (name) VALUES ('rw-good-2')").then(() => ({
        kind: "rw-write-2",
        ok: true,
      })),
      queryMysql(sharedKey, roCfg, "SELECT COUNT(*) AS n FROM ro_items").then(() => ({
        kind: "ro-count",
        ok: true,
      })),
    ];

    const results = await Promise.all(tasks);
    expect(results).toEqual([
      { kind: "ro-write", ok: false, errno: 1792 },
      { kind: "rw-write-1", ok: true },
      { kind: "ro-sleep", ok: true },
      { kind: "ro-err", ok: false, errno: 1146 },
      { kind: "rw-write-2", ok: true },
      { kind: "ro-count", ok: true },
    ]);

    const rows = await snapshotRows();
    expect(rows.map((r) => r.name).sort()).toEqual(["alpha", "beta", "rw-good-1", "rw-good-2"]);
    expect(await countActiveTrx()).toBe(0);
  });
});
