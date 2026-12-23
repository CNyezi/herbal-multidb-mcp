import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_INDEX = path.resolve(__dirname, "../dist/index.js");

const TEST_PORT = process.env.HERBAL_TEST_MYSQL_PORT ? Number(process.env.HERBAL_TEST_MYSQL_PORT) : 0;
const TEST_HOST = process.env.HERBAL_TEST_MYSQL_HOST ?? "127.0.0.1";
const TEST_DB = process.env.HERBAL_TEST_MYSQL_DB ?? "herbal_mysql_ro_test";
const TEST_USER = process.env.HERBAL_TEST_MYSQL_USER ?? "root";
const TEST_PASSWORD = process.env.HERBAL_TEST_MYSQL_PASSWORD ?? "herbal_root";
const EXPECTED_MARKER = process.env.HERBAL_TEST_MYSQL_MARKER ?? "herbal-isolated-mysql-ro-test";

const shouldRun = Boolean(TEST_PORT);

type ToolResponse = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
};

describe.skipIf(!shouldRun)("MCP query tool end-to-end against isolated MySQL", () => {
  const SUITE_DB = `herbal_mysql_ro_test_mcp_${process.pid}`;
  const SUITE_NOPRIV_USER = `ro_nopriv_${process.pid}`;
  let bootstrapPool: mysql.Pool;
  let adminPool: mysql.Pool;
  let tmpHome = "";
  let client: Client;
  let transport: StdioClientTransport;

  async function callQuery(connection: string, sql: string): Promise<{ isError: boolean; text: string }> {
    const res = (await client.callTool({
      name: "query",
      arguments: { project: "isolated-mysql-it", connection, sql },
    })) as ToolResponse;
    const text = res.content.map((c) => c.text ?? "").join("\n");
    return { isError: Boolean(res.isError), text };
  }

  async function snapshotItems() {
    const [rows] = await adminPool.query<mysql.RowDataPacket[]>(
      "SELECT id, name FROM items ORDER BY id",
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

    const [idRows] = await bootstrapPool.query<mysql.RowDataPacket[]>("SELECT DATABASE() AS db");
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
      CREATE TABLE items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(64) NOT NULL,
        meta JSON NOT NULL,
        KEY idx_name (name)
      ) ENGINE=InnoDB
    `);
    await adminPool.query(`
      INSERT INTO items (name, meta) VALUES
        ('root', '{"role":"admin","score":10}'),
        ('ops', '{"role":"ops","score":20}'),
        ('viewer', '{"role":"viewer","score":30}')
    `);
    await adminPool.query(`
      CREATE TABLE ro_guard_marker (marker VARCHAR(128) PRIMARY KEY) ENGINE=InnoDB
    `);
    await adminPool.query("INSERT INTO ro_guard_marker (marker) VALUES (?)", [EXPECTED_MARKER]);
    await adminPool.query(`
      CREATE FUNCTION write_item_fn(p_name VARCHAR(64)) RETURNS INT DETERMINISTIC MODIFIES SQL DATA
      BEGIN
        INSERT INTO items (name, meta) VALUES (p_name, '{}');
        RETURN 1;
      END
    `);

    await adminPool.query(`DROP USER IF EXISTS '${SUITE_NOPRIV_USER}'@'%'`);
    await adminPool.query(
      `CREATE USER '${SUITE_NOPRIV_USER}'@'%' IDENTIFIED BY 'ro_nopriv_pass'`,
    );
    await adminPool.query(`GRANT SELECT ON \`${SUITE_DB}\`.* TO '${SUITE_NOPRIV_USER}'@'%'`);
    await adminPool.query("FLUSH PRIVILEGES");

    tmpHome = mkdtempSync(path.join(os.tmpdir(), "herbal-mcp-mysql-it-"));
    const cfgDir = path.join(tmpHome, ".config", "db-mcp");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      path.join(cfgDir, "config.yaml"),
      `projects:
  isolated-mysql-it:
    connections:
      ro-mysql:
        type: mysql
        host: ${TEST_HOST}
        port: ${TEST_PORT}
        database: ${SUITE_DB}
        user: ${TEST_USER}
        password: ${TEST_PASSWORD}
        allowWrite: false
      rw-mysql:
        type: mysql
        host: ${TEST_HOST}
        port: ${TEST_PORT}
        database: ${SUITE_DB}
        user: ${TEST_USER}
        password: ${TEST_PASSWORD}
        allowWrite: true
      nopriv-mysql:
        type: mysql
        host: ${TEST_HOST}
        port: ${TEST_PORT}
        database: ${SUITE_DB}
        user: ${SUITE_NOPRIV_USER}
        password: ro_nopriv_pass
        allowWrite: false
`,
      { mode: 0o600 },
    );

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_INDEX],
      env: { ...process.env, HOME: tmpHome } as Record<string, string>,
    });
    client = new Client({ name: "herbal-mcp-mysql-it-client", version: "0.0.1" });
    await client.connect(transport);
  });

  afterAll(async () => {
    await client?.close();
    await transport?.close();
    let remainingTrx = 0;
    try {
      if (adminPool) {
        remainingTrx = await countActiveTrx();
        await adminPool.query(`DROP USER IF EXISTS '${SUITE_NOPRIV_USER}'@'%'`);
        await adminPool.end();
      }
    } finally {
      if (bootstrapPool) {
        await bootstrapPool.query(`DROP DATABASE IF EXISTS \`${SUITE_DB}\``);
        await bootstrapPool.end();
      }
      if (tmpHome) {
        rmSync(tmpHome, { recursive: true, force: true });
      }
    }
    expect(remainingTrx).toBe(0);
  });

  it("executes SELECT, WITH, VALUES, TABLE, DESC/DESCRIBE, window functions, JSON functions, and optimizer hints", async () => {
    const marker = await callQuery("ro-mysql", "SELECT marker FROM ro_guard_marker");
    expect(marker.isError).toBe(false);
    expect(JSON.parse(marker.text).rows).toEqual([{ marker: EXPECTED_MARKER }]);

    const withRes = await callQuery(
      "ro-mysql",
      "WITH c AS (SELECT id FROM items) SELECT COUNT(*) AS n FROM c",
    );
    expect(withRes.isError).toBe(false);
    expect(Number(JSON.parse(withRes.text).rows[0].n)).toBe(3);

    const valsRes = await callQuery("ro-mysql", "VALUES ROW(1, 'a'), ROW(2, 'b')");
    expect(valsRes.isError).toBe(false);
    expect(JSON.parse(valsRes.text).rows).toHaveLength(2);

    const tblRes = await callQuery("ro-mysql", "TABLE items");
    expect(tblRes.isError).toBe(false);
    expect(JSON.parse(tblRes.text).rows).toHaveLength(3);

    const descRes = await callQuery("ro-mysql", "DESC items");
    expect(descRes.isError).toBe(false);
    expect(JSON.parse(descRes.text).rows.map((r: { Field: string }) => r.Field)).toEqual([
      "id",
      "name",
      "meta",
    ]);

    const describeRes = await callQuery("ro-mysql", "DESCRIBE items");
    expect(describeRes.isError).toBe(false);
    expect(JSON.parse(describeRes.text).rows).toHaveLength(3);

    const winRes = await callQuery(
      "ro-mysql",
      "SELECT id, name, ROW_NUMBER() OVER (ORDER BY id) AS rn FROM items",
    );
    expect(winRes.isError).toBe(false);
    expect(JSON.parse(winRes.text).rows.map((r: { rn: number }) => Number(r.rn))).toEqual([1, 2, 3]);

    const jsonRes = await callQuery(
      "ro-mysql",
      "SELECT id, JSON_EXTRACT(meta, '$.role') AS r1, meta->>'$.role' AS r2 FROM items ORDER BY id",
    );
    expect(jsonRes.isError).toBe(false);
    expect(JSON.parse(jsonRes.text).rows[0].r2).toBe("admin");

    const jsonTableRes = await callQuery(
      "ro-mysql",
      `SELECT * FROM JSON_TABLE('[{"a":1},{"a":2}]', '$[*]' COLUMNS(a INT PATH '$.a')) AS jt`,
    );
    expect(jsonTableRes.isError).toBe(false);
    expect(JSON.parse(jsonTableRes.text).rows).toEqual([{ a: 1 }, { a: 2 }]);

    const hintRes = await callQuery(
      "ro-mysql",
      "SELECT /*+ MAX_EXECUTION_TIME(2000) */ COUNT(*) AS n FROM items",
    );
    expect(hintRes.isError).toBe(false);
    expect(Number(JSON.parse(hintRes.text).rows[0].n)).toBe(3);

    // Parenthesized queries & EXPLAIN with parenthesized queries
    const parenUnion = await callQuery("ro-mysql", "(SELECT 1 AS v) UNION ALL (SELECT 2 AS v)");
    expect(parenUnion.isError, parenUnion.text).toBe(false);
    expect(JSON.parse(parenUnion.text).rows).toHaveLength(2);

    const expParen = await callQuery("ro-mysql", "EXPLAIN (SELECT 1) UNION ALL (SELECT 2)");
    expect(expParen.isError, expParen.text).toBe(false);
    expect(JSON.parse(expParen.text).rows.length).toBeGreaterThan(0);

    const expAnalyzeParen = await callQuery(
      "ro-mysql",
      "EXPLAIN ANALYZE (SELECT 1) UNION ALL (SELECT 2)",
    );
    expect(expAnalyzeParen.isError, expAnalyzeParen.text).toBe(false);

    // CHECKSUM TABLE is read-only and allowed on MySQL
    const checksumRes = await callQuery("ro-mysql", "CHECKSUM TABLE items");
    expect(checksumRes.isError, checksumRes.text).toBe(false);
    expect(JSON.parse(checksumRes.text).rows).toHaveLength(1);

    const checksumExtRes = await callQuery("ro-mysql", "CHECKSUM TABLE items EXTENDED");
    expect(checksumExtRes.isError, checksumExtRes.text).toBe(false);
    expect(JSON.parse(checksumExtRes.text).rows).toHaveLength(1);

    const checksumPluralRes = await callQuery("ro-mysql", "CHECKSUM TABLES items");
    expect(checksumPluralRes.isError, checksumPluralRes.text).toBe(false);
    expect(JSON.parse(checksumPluralRes.text).rows).toHaveLength(1);
  });

  it("executes full SHOW family and MySQL config/status views", async () => {
    for (const sql of [
      "SHOW PROCESSLIST",
      "SHOW FULL PROCESSLIST",
      "SHOW VARIABLES LIKE 'max_connections'",
      "SHOW GLOBAL VARIABLES",
      "SHOW GLOBAL VARIABLES LIKE 'max_connections'",
      "SHOW GLOBAL VARIABLES WHERE Variable_name = 'max_connections'",
      "SHOW SESSION VARIABLES",
      "SHOW SESSION VARIABLES LIKE 'sql_mode'",
      "SHOW SESSION VARIABLES WHERE Variable_name = 'sql_mode'",
      "SHOW STATUS LIKE 'Threads_connected'",
      "SHOW GLOBAL STATUS LIKE 'Threads_connected'",
      "SHOW INDEX FROM items",
      "SHOW CREATE TABLE items",
      "SHOW ENGINE INNODB STATUS",
      "SHOW TABLE STATUS",
      "SHOW GRANTS",
      "SHOW BINLOG EVENTS LIMIT 5",
      "SHOW BINARY LOGS",
      "SHOW BINARY LOG STATUS",
      "SHOW REPLICA STATUS",
    ]) {
      const res = await callQuery("ro-mysql", sql);
      expect(res.isError, `${sql}: ${res.text}`).toBe(false);
    }

    // @@var, @@global.var, @@session.var
    const sysVars = await callQuery(
      "ro-mysql",
      "SELECT @@max_connections AS mc, @@global.max_connections AS gmc, @@session.sql_mode AS sm",
    );
    expect(sysVars.isError).toBe(false);
    const row = JSON.parse(sysVars.text).rows[0];
    expect(Number(row.mc)).toBeGreaterThan(0);
    expect(Number(row.gmc)).toBeGreaterThan(0);

    // performance_schema, information_schema, sys views
    const perfVar = await callQuery(
      "ro-mysql",
      "SELECT VARIABLE_NAME, VARIABLE_VALUE FROM performance_schema.global_variables WHERE VARIABLE_NAME = 'max_connections'",
    );
    expect(perfVar.isError).toBe(false);
    expect(JSON.parse(perfVar.text).rows).toHaveLength(1);

    const perfStat = await callQuery(
      "ro-mysql",
      "SELECT VARIABLE_NAME, VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME = 'Threads_connected'",
    );
    expect(perfStat.isError).toBe(false);
    expect(JSON.parse(perfStat.text).rows).toHaveLength(1);

    const infoTbl = await callQuery(
      "ro-mysql",
      "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'items'",
    );
    expect(infoTbl.isError).toBe(false);
    expect(JSON.parse(infoTbl.text).rows).toHaveLength(1);

    const sysVer = await callQuery("ro-mysql", "SELECT sys_version FROM sys.version");
    expect(sysVer.isError).toBe(false);
    expect(JSON.parse(sysVer.text).rows).toHaveLength(1);
  });

  it("executes EXPLAIN plain (incl. DML), ANALYZE, FORMAT=JSON/TREE, FOR CONNECTION, and preserves native DB errors", async () => {
    const before = await snapshotItems();

    const expPlain = await callQuery("ro-mysql", "EXPLAIN SELECT * FROM items WHERE name = 'root'");
    expect(expPlain.isError).toBe(false);
    expect(JSON.parse(expPlain.text).rows.length).toBeGreaterThan(0);

    // Plain EXPLAIN with INSERT / UPDATE / DELETE passes sql-guard, and MySQL 8.4's
    // START TRANSACTION READ ONLY natively rejects DML EXPLAIN with errno 1792 (data unchanged).
    for (const sql of [
      "EXPLAIN INSERT INTO items (name, meta) VALUES ('plan-only', '{}')",
      "EXPLAIN UPDATE items SET name = 'plan-only' WHERE id = 1",
      "EXPLAIN DELETE FROM items WHERE id = 1",
    ]) {
      const res = await callQuery("ro-mysql", sql);
      expect(res.isError, sql).toBe(true);
      expect(res.text, sql).not.toMatch(/^BLOCKED:/);
      expect(res.text, sql).toMatch(/READ ONLY transaction/i);
    }

    const expAnalyze = await callQuery("ro-mysql", "EXPLAIN ANALYZE SELECT * FROM items");
    expect(expAnalyze.isError).toBe(false);
    expect(expAnalyze.text).toMatch(/actual time/i);

    const expJson = await callQuery("ro-mysql", "EXPLAIN FORMAT=JSON SELECT * FROM items");
    expect(expJson.isError).toBe(false);
    const jsonRows = JSON.parse(expJson.text).rows as Array<{ EXPLAIN: string }>;
    const planObj = JSON.parse(jsonRows[0].EXPLAIN) as Record<string, unknown>;
    expect(planObj).toHaveProperty("query_block");

    const expTree = await callQuery("ro-mysql", "EXPLAIN FORMAT=TREE SELECT * FROM items");
    expect(expTree.isError).toBe(false);
    expect(expTree.text).toMatch(/cost=/i);

    // EXPLAIN FOR CONNECTION against an active query on adminPool
    const conn = await adminPool.getConnection();
    try {
      const [cidRows] = await conn.query<mysql.RowDataPacket[]>("SELECT CONNECTION_ID() AS cid");
      const targetCid = Number(cidRows[0].cid);
      const running = conn.query("SELECT SLEEP(1), COUNT(*) FROM items");
      await new Promise((r) => setTimeout(r, 100));
      const expForConn = await callQuery("ro-mysql", `EXPLAIN FOR CONNECTION ${targetCid}`);
      await running;
      expect(expForConn.isError, expForConn.text).toBe(false);
      expect(JSON.parse(expForConn.text).rows.length).toBeGreaterThan(0);
    } finally {
      conn.release();
    }

    // Native permission error preserved verbatim (restricted user lacks PROCESS privilege)
    const permErr = await callQuery("nopriv-mysql", "SHOW ENGINE INNODB STATUS");
    expect(permErr.isError).toBe(true);
    expect(permErr.text).not.toMatch(/^BLOCKED:/);
    expect(permErr.text).toMatch(/PROCESS privilege/i);

    // Native MySQL 8.4 syntax/version error preserved verbatim (SHOW MASTER STATUS removed in 8.4)
    const verErr = await callQuery("ro-mysql", "SHOW MASTER STATUS");
    expect(verErr.isError).toBe(true);
    expect(verErr.text).not.toMatch(/^BLOCKED:/);
    expect(verErr.text).toMatch(/syntax/i);

    expect(await snapshotItems()).toEqual(before);
    expect(await countActiveTrx()).toBe(0);
  });

  it("blocks writes (tool vs DB), executable comments /*! */, config mutations without residue, and multi-statement", async () => {
    const before = await snapshotItems();

    const readSettings = async () => {
      const roVal = JSON.parse(
        (
          await callQuery(
            "ro-mysql",
            "SELECT @@global.max_execution_time AS g, @@session.max_execution_time AS s",
          )
        ).text,
      ).rows[0] as { g: number; s: number };
      const [adminRows] = await adminPool.query<mysql.RowDataPacket[]>(
        "SELECT @@global.max_execution_time AS g",
      );
      const [persistedRows] = await adminPool.query<mysql.RowDataPacket[]>(
        "SELECT COUNT(*) AS n FROM performance_schema.persisted_variables",
      );
      return {
        roGlobal: Number(roVal.g),
        roSession: Number(roVal.s),
        adminGlobal: Number(adminRows[0].g),
        persistedCount: Number(persistedRows[0].n),
      };
    };

    const settingsBefore = await readSettings();

    // Determine a directory MySQL can actually write to so OUTFILE/DUMPFILE tests prove real prevention
    const [sfpRows] = await adminPool.query<mysql.RowDataPacket[]>("SELECT @@secure_file_priv AS dir");
    const rawSfp = sfpRows[0]?.dir;
    const outDir = typeof rawSfp === "string" && rawSfp.length > 0 ? rawSfp.replace(/\/$/, "") : "/tmp";
    const leakOutfile = `${outDir}/herbal_rework_leak_out_${process.pid}.txt`;
    const leakDumpfile = `${outDir}/herbal_rework_leak_dump_${process.pid}.txt`;
    const leakCrOutfile = `${outDir}/herbal_rework_leak_cr_${process.pid}.txt`;
    const leakSci1 = `${outDir}/herbal_rework_leak3_${process.pid}.txt`;
    const leakSci2 = `${outDir}/herbal_rework_leak4_${process.pid}.txt`;
    const leakSciDump = `${outDir}/herbal_rework_leak_sci_dump_${process.pid}.txt`;
    const leakMixedCase = `${outDir}/herbal_rework_leak_case_${process.pid}.txt`;
    const leakCmtNl = `${outDir}/herbal_rework_leak_cmtnl_${process.pid}.txt`;

    // Benign --1 arithmetic and longer column names like outfile_name remain allowed
    const arithRes = await callQuery("ro-mysql", "SELECT 5--1 AS v");
    expect(arithRes.isError, arithRes.text).toBe(false);
    expect(Number(JSON.parse(arithRes.text).rows[0].v)).toBe(6);

    const colNameRes = await callQuery(
      "ro-mysql",
      "SELECT 1 AS outfile_name, 2 AS dumpfile_col, 3 AS load_file_path",
    );
    expect(colNameRes.isError, colNameRes.text).toBe(false);
    expect(JSON.parse(colNameRes.text).rows).toEqual([
      { outfile_name: 1, dumpfile_col: 2, load_file_path: 3 },
    ]);

    // Tool-blocked statements
    for (const sql of [
      "INSERT INTO items (name, meta) VALUES ('bad', '{}')",
      "UPDATE items SET name = 'bad' WHERE id = 1",
      "DELETE FROM items WHERE id = 1",
      "CREATE TABLE bad_tbl (id INT)",
      "DROP TABLE items",
      "TRUNCATE TABLE items",
      "SET max_execution_time = 9999",
      "SET GLOBAL max_execution_time = 9999",
      "SET PERSIST max_execution_time = 9999",
      "KILL 1",
      "FLUSH TABLES",
      `SELECT * FROM items INTO OUTFILE '${leakOutfile}'`,
      `SELECT * FROM items INTO /* c */ DUMPFILE '${leakDumpfile}'`,
      `SELECT 5--1 INTO OUTFILE '${leakOutfile}'`,
      `SELECT 5--1 INTO DUMPFILE '${leakDumpfile}'`,
      `SELECT 1 -- \r'\n INTO OUTFILE '${leakCrOutfile}' -- '`,
      `SELECT 1 # \r'\n INTO OUTFILE '${leakCrOutfile}' -- '`,
      `SELECT 1e5INTO OUTFILE '${leakSci1}'`,
      `SELECT 1.5e1INTO OUTFILE '${leakSci2}'`,
      `SELECT 1e5INTO DUMPFILE '${leakSciDump}'`,
      `SELECT 1.5e1INTO OuTfIlE '${leakMixedCase}'`,
      `SELECT 1e5INTO DuMpFiLe '${leakMixedCase}'`,
      `SELECT 1e5INTO /* c */ OUTFILE '${leakCmtNl}'`,
      `SELECT 1.5e1INTO\nOUTFILE '${leakCmtNl}'`,
      `SELECT 1 INTO /* c */ DUMPFILE '${leakCmtNl}'`,
      `SELECT 1 INTO\nDUMPFILE '${leakCmtNl}'`,
      "SELECT LoAd_FiLe('/etc/passwd')",
      `LOAD DATA INFILE '${leakSci1}' INTO TABLE items`,
      `LOAD XML INFILE '${leakSci1}' INTO TABLE items`,
      "/*! INSERT INTO items (name, meta) VALUES ('exec-cmt', '{}') */",
      "/*!50000 UPDATE items SET name = 'exec-cmt' WHERE id = 1 */",
      "/* comment */ INSERT INTO items (name, meta) VALUES ('cmt-ins', '{}')",
      "-- comment\nDELETE FROM items WHERE id = 1",
      "# comment\nUPDATE items SET name = 'cmt-upd' WHERE id = 1",
      "EXPLAIN ANALYZE INSERT INTO items (name, meta) VALUES ('bad', '{}')",
      "EXPLAIN ANALYZE UPDATE items SET name = 'bad' WHERE id = 1",
      "EXPLAIN ANALYZE DELETE FROM items WHERE id = 1",
      "EXPLAIN ANALYZE CREATE TABLE bad_tbl AS SELECT * FROM items",
      "EXPLAIN EXPLAIN SELECT * FROM items",
      "SELECT 1; DROP TABLE items",
    ]) {
      const res = await callQuery("ro-mysql", sql);
      expect(res.isError, sql).toBe(true);
      expect(res.text, sql).toMatch(/^BLOCKED:/);
    }

    // Confirm none of the OUTFILE/DUMPFILE paths were created on the MySQL host
    for (const filePath of [
      leakOutfile,
      leakDumpfile,
      leakCrOutfile,
      leakSci1,
      leakSci2,
      leakSciDump,
      leakMixedCase,
      leakCmtNl,
    ]) {
      const [loaded] = await adminPool.query<mysql.RowDataPacket[]>("SELECT LOAD_FILE(?) AS content", [
        filePath,
      ]);
      expect(loaded[0].content, filePath).toBeNull();
    }

    // Verify zero config residue on same connection and independent adminPool
    expect(await readSettings()).toEqual(settingsBefore);

    // DB-blocked inside START TRANSACTION READ ONLY (1792 / 25006)
    for (const sql of [
      "WITH c AS (SELECT id FROM items WHERE id = 1) UPDATE items JOIN c ON items.id = c.id SET items.name = 'cte-upd'",
      "WITH c AS (SELECT id FROM items WHERE id = 1) DELETE items FROM items JOIN c ON items.id = c.id",
      "SELECT write_item_fn('fn-write')",
    ]) {
      const res = await callQuery("ro-mysql", sql);
      expect(res.isError, sql).toBe(true);
      expect(res.text, sql).toMatch(/READ ONLY transaction/i);
    }

    expect(await snapshotItems()).toEqual(before);
    expect(await countActiveTrx()).toBe(0);
  });

  it("recovers after query error and timeout, and keeps concurrent ro/rw isolated", async () => {
    const errRes = await callQuery("ro-mysql", "SELECT * FROM missing_tbl_xyz");
    expect(errRes.isError).toBe(true);
    expect(errRes.text).toMatch(/doesn't exist/i);

    const afterErr = await callQuery("ro-mysql", "SELECT COUNT(*) AS n FROM items");
    expect(afterErr.isError).toBe(false);
    expect(Number(JSON.parse(afterErr.text).rows[0].n)).toBe(3);

    const timeoutRes = await callQuery(
      "ro-mysql",
      `WITH d AS (
         SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4
         UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9
       )
       SELECT /*+ MAX_EXECUTION_TIME(100) */ COUNT(*) FROM d a, d b, d c, d e, d f, d g, d h`,
    );
    expect(timeoutRes.isError).toBe(true);
    expect(timeoutRes.text).toMatch(/maximum statement execution time exceeded/i);

    const afterTimeout = await callQuery("ro-mysql", "SELECT COUNT(*) AS n FROM items");
    expect(afterTimeout.isError).toBe(false);
    expect(Number(JSON.parse(afterTimeout.text).rows[0].n)).toBe(3);

    const concurrent = await Promise.all([
      callQuery("ro-mysql", "SELECT COUNT(*) AS n FROM items"),
      callQuery("rw-mysql", "INSERT INTO items (name, meta) VALUES ('rw-added', '{}')"),
      callQuery(
        "ro-mysql",
        "WITH c AS (SELECT id FROM items WHERE id = 1) UPDATE items JOIN c ON items.id = c.id SET items.name = 'ro-bad'",
      ),
      callQuery("ro-mysql", "SHOW TABLES"),
      callQuery("rw-mysql", "SELECT COUNT(*) AS n FROM items"),
    ]);

    expect(concurrent[0].isError).toBe(false);
    expect(concurrent[1].isError).toBe(false);
    expect(concurrent[2].isError).toBe(true);
    expect(concurrent[2].text).toMatch(/READ ONLY transaction/i);
    expect(concurrent[3].isError).toBe(false);
    expect(concurrent[4].isError).toBe(false);

    const after = await snapshotItems();
    expect(after.map((r) => r.name)).toEqual(["root", "ops", "viewer", "rw-added"]);
    expect(await countActiveTrx()).toBe(0);
  });
});
