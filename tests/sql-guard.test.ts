import { describe, it, expect } from "vitest";
import { validateSql } from "../src/sql-guard.js";

describe("validateSql", () => {
  // Allowed
  it("allows simple SELECT", () => {
    expect(validateSql("SELECT * FROM users")).toEqual({ ok: true });
  });

  it("allows SELECT with JOIN and WHERE", () => {
    expect(
      validateSql("SELECT u.name, o.id FROM users u JOIN orders o ON u.id = o.user_id WHERE u.active = 1")
    ).toEqual({ ok: true });
  });

  it("allows SELECT with subquery", () => {
    expect(
      validateSql("SELECT * FROM users WHERE id IN (SELECT user_id FROM orders)")
    ).toEqual({ ok: true });
  });

  it("allows SHOW statements", () => {
    expect(validateSql("SHOW TABLES")).toEqual({ ok: true });
  });

  it("allows DESCRIBE/DESC", () => {
    expect(validateSql("DESCRIBE users")).toEqual({ ok: true });
  });

  it("allows EXPLAIN", () => {
    expect(validateSql("EXPLAIN SELECT * FROM users")).toEqual({ ok: true });
  });

  // Blocked
  it("blocks INSERT", () => {
    const result = validateSql("INSERT INTO users (name) VALUES ('test')");
    expect(result.ok).toBe(false);
  });

  it("blocks UPDATE", () => {
    const result = validateSql("UPDATE users SET name = 'test'");
    expect(result.ok).toBe(false);
  });

  it("blocks DELETE", () => {
    const result = validateSql("DELETE FROM users WHERE id = 1");
    expect(result.ok).toBe(false);
  });

  it("blocks DROP", () => {
    const result = validateSql("DROP TABLE users");
    expect(result.ok).toBe(false);
  });

  it("blocks ALTER", () => {
    const result = validateSql("ALTER TABLE users ADD COLUMN age INT");
    expect(result.ok).toBe(false);
  });

  it("blocks TRUNCATE", () => {
    const result = validateSql("TRUNCATE TABLE users");
    expect(result.ok).toBe(false);
  });

  it("blocks multi-statement injection", () => {
    const result = validateSql("SELECT 1; DROP TABLE users");
    expect(result.ok).toBe(false);
  });

  // allowWrite mode
  it("allows INSERT when allowWrite is true", () => {
    expect(validateSql("INSERT INTO users (name) VALUES ('test')", true)).toEqual({ ok: true });
  });

  it("allows UPDATE when allowWrite is true", () => {
    expect(validateSql("UPDATE users SET name = 'test' WHERE id = 1", true)).toEqual({ ok: true });
  });

  it("allows DELETE when allowWrite is true", () => {
    expect(validateSql("DELETE FROM users WHERE id = 1", true)).toEqual({ ok: true });
  });

  it("still blocks DROP even with allowWrite", () => {
    const result = validateSql("DROP TABLE users", true);
    expect(result.ok).toBe(false);
  });

  it("still blocks TRUNCATE even with allowWrite", () => {
    const result = validateSql("TRUNCATE TABLE users", true);
    expect(result.ok).toBe(false);
  });

  it("still blocks multi-statement even with allowWrite", () => {
    const result = validateSql("INSERT INTO users (name) VALUES ('a'); DROP TABLE users", true);
    expect(result.ok).toBe(false);
  });

  // Security — fail-closed on parse failure (issue #1)
  it("fail-closed: rejects an unparseable SELECT in read-only mode", () => {
    // node-sql-parser cannot parse JSON_TABLE; must NOT fall through to allow.
    const result = validateSql("SELECT JSON_TABLE(@x, '$[*]' COLUMNS(v INT PATH '$')) AS j");
    expect(result.ok).toBe(false);
  });

  it("fail-closed: rejects an unparseable statement with allowWrite (could hide DROP/TRUNCATE)", () => {
    const result = validateSql("TRUNCATE users PARTITION (p0)", true);
    expect(result.ok).toBe(false);
  });

  // Security — block file I/O that parses as a plain SELECT
  it("blocks SELECT ... INTO OUTFILE in read-only mode", () => {
    expect(validateSql("SELECT * FROM users INTO OUTFILE '/tmp/pwn'").ok).toBe(false);
  });

  it("blocks SELECT ... INTO DUMPFILE in read-only mode", () => {
    expect(validateSql("SELECT data FROM t INTO DUMPFILE '/tmp/pwn'").ok).toBe(false);
  });

  it("blocks load_file() in read-only mode", () => {
    expect(validateSql("SELECT load_file('/etc/passwd')").ok).toBe(false);
  });

  it("blocks INTO OUTFILE even with allowWrite", () => {
    expect(validateSql("SELECT * FROM users INTO OUTFILE '/tmp/pwn'", true).ok).toBe(false);
  });

  it("blocks LOAD DATA INFILE even with allowWrite", () => {
    expect(validateSql("LOAD DATA INFILE '/tmp/x' INTO TABLE t", true).ok).toBe(false);
  });

  // PostgreSQL read-only dialect support
  describe("postgres read-only dialect", () => {
    it("allows :: cast, AT TIME ZONE, FILTER (WHERE), and aggregate ORDER BY", () => {
      expect(validateSql("SELECT now()::date AS d", false, "postgres")).toEqual({ ok: true });
      expect(validateSql("SELECT now() AT TIME ZONE 'UTC' AS d", false, "postgres")).toEqual({ ok: true });
      expect(
        validateSql(
          "SELECT count(*) FILTER (WHERE id > 1) AS n FROM admin.admin_roles",
          false,
          "postgres",
        ),
      ).toEqual({ ok: true });
      expect(
        validateSql("SELECT string_agg(name, ',' ORDER BY id) FROM admin.admin_roles", false, "postgres"),
      ).toEqual({ ok: true });
    });

    it("allows existing valid PG queries: WITH, CASE, date, count DISTINCT, jsonb ? and @>", () => {
      expect(
        validateSql("WITH c AS (SELECT id FROM admin.admin_roles) SELECT count(*) FROM c", false, "postgres"),
      ).toEqual({ ok: true });
      expect(
        validateSql("SELECT CASE WHEN id > 1 THEN 'a' ELSE 'b' END FROM admin.admin_roles", false, "postgres"),
      ).toEqual({ ok: true });
      expect(validateSql("SELECT date '2026-01-01' AS d", false, "postgres")).toEqual({ ok: true });
      expect(
        validateSql("SELECT count(DISTINCT id) FROM admin.admin_roles", false, "postgres"),
      ).toEqual({ ok: true });
      expect(validateSql("SELECT meta ? 'k' FROM admin.admin_roles", false, "postgres")).toEqual({
        ok: true,
      });
      expect(
        validateSql("SELECT meta @> '{\"role\":\"admin\"}'::jsonb FROM admin.admin_roles", false, "postgres"),
      ).toEqual({ ok: true });
      expect(
        validateSql("SELECT interval, rows FROM admin.admin_roles", false, "postgres"),
      ).toEqual({ ok: true });
    });

    it("allows leading EXPLAIN with all valid PG options, plain EXPLAIN DML, and rejects invalid forms", () => {
      // Valid single SELECT / WITH / VALUES / TABLE after leading EXPLAIN and options
      for (const sql of [
        "EXPLAIN SELECT * FROM admin.admin_roles",
        "  explain\n\tSELECT count(*) FILTER (WHERE id > 1) AS n FROM admin.admin_roles",
        "EXPLAIN WITH c AS (SELECT 1) SELECT * FROM c",
        "EXPLAIN SELECT now()::date AS d;",
        "EXPLAIN ANALYZE SELECT 1",
        "EXPLAIN ANALYSE SELECT 1",
        "EXPLAIN VERBOSE SELECT 1",
        "EXPLAIN ANALYZE VERBOSE SELECT 1",
        "EXPLAIN\n  AnAlYzE\n  VeRbOsE\n  SELECT * FROM admin.admin_roles",
        "EXPLAIN (ANALYZE, BUFFERS) SELECT 1",
        "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT * FROM admin.admin_roles",
        "EXPLAIN(ANALYZE) SELECT 1",
        "EXPLAIN (COSTS false) SELECT 1",
        "EXPLAIN (ANALYZE ON, VERBOSE OFF, COSTS TRUE, TIMING FALSE, SUMMARY 1, BUFFERS 0) SELECT 1",
        "EXPLAIN (SETTINGS true, WAL off, MEMORY on, GENERIC_PLAN false, SERIALIZE NONE, FORMAT YAML) SELECT 1",
        "EXPLAIN (ANALYZE, SERIALIZE TEXT, FORMAT XML) SELECT 1",
        "EXPLAIN (ANALYZE, SERIALIZE BINARY, FORMAT TEXT) SELECT 1",
        "EXPLAIN (ANALYZE FALSE) INSERT INTO admin.admin_roles (name) VALUES ('x')",
        "EXPLAIN (ANALYZE OFF) UPDATE admin.admin_roles SET name = 'x' WHERE id = 1",
        "EXPLAIN (ANALYZE 0) DELETE FROM admin.admin_roles WHERE id = 1",
        "EXPLAIN INSERT INTO admin.admin_roles (name) VALUES ('x')",
        "EXPLAIN UPDATE admin.admin_roles SET name = 'x' WHERE id = 1",
        "EXPLAIN DELETE FROM admin.admin_roles WHERE id = 1",
        "EXPLAIN VERBOSE INSERT INTO admin.admin_roles (name) VALUES ('x')",
        "EXPLAIN ANALYZE WITH c AS (SELECT 1) SELECT * FROM c",
        "EXPLAIN ANALYZE VALUES (1, 'a')",
        "EXPLAIN ANALYZE TABLE admin.admin_roles",
        "EXPLAIN (SELECT 1) UNION ALL (SELECT 2)",
        "EXPLAIN ((SELECT 1) UNION ALL (SELECT 2))",
        "EXPLAIN (ANALYZE, BUFFERS) (SELECT 1) UNION ALL (SELECT 2)",
        "EXPLAIN ANALYZE (SELECT 1) UNION ALL (SELECT 2)",
        "EXPLAIN VERBOSE (SELECT 1) UNION ALL (SELECT 2)",
        "EXPLAIN (WITH c AS (SELECT 1) SELECT * FROM c)",
        "EXPLAIN (VALUES (1, 'a'))",
        "EXPLAIN (TABLE admin.admin_roles) LIMIT 1",
      ]) {
        expect(validateSql(sql, false, "postgres"), sql).toEqual({ ok: true });
      }

      // Rejected EXPLAIN ANALYZE with DML/DDL, parenthesized DML, and plain EXPLAIN with DDL/SHOW
      for (const sql of [
        "EXPLAIN ANALYZE INSERT INTO admin.admin_roles (name) VALUES ('x')",
        "EXPLAIN ANALYZE UPDATE admin.admin_roles SET name = 'x' WHERE id = 1",
        "EXPLAIN ANALYZE DELETE FROM admin.admin_roles WHERE id = 1",
        "EXPLAIN ANALYZE CREATE TABLE t_copy AS SELECT 1",
        "EXPLAIN (ANALYZE, BUFFERS) INSERT INTO admin.admin_roles (name) VALUES ('x')",
        "EXPLAIN (ANALYZE ON) DELETE FROM admin.admin_roles WHERE id = 1",
        "EXPLAIN (ANALYSE TRUE) UPDATE admin.admin_roles SET name = 'x'",
        "EXPLAIN (ANALYZE 1) CREATE TABLE t_copy AS SELECT 1",
        "EXPLAIN (ANALYZE) (INSERT INTO admin.admin_roles (name) VALUES ('x'))",
        "EXPLAIN (ANALYZE FALSE) (INSERT INTO admin.admin_roles (name) VALUES ('x'))",
        "EXPLAIN (INSERT INTO admin.admin_roles (name) VALUES ('x'))",
        "EXPLAIN (DROP TABLE admin.admin_roles)",
        "EXPLAIN (SHOW work_mem)",
        "EXPLAIN DROP TABLE admin.admin_roles",
        "EXPLAIN TRUNCATE TABLE admin.admin_roles",
        "EXPLAIN CREATE TABLE t_copy AS SELECT 1",
        "EXPLAIN SHOW search_path",
      ]) {
        expect(validateSql(sql, false, "postgres").ok, sql).toBe(false);
      }

      // Rejected nested EXPLAIN, bare EXPLAIN, malformed options/prefixes
      for (const sql of [
        "EXPLAIN EXPLAIN SELECT 1",
        "EXPLAIN (ANALYZE) EXPLAIN SELECT 1",
        "EXPLAIN",
        "EXPLAIN ;",
        "EXPLAIN () SELECT 1",
        "EXPLAIN (ANALYZE,) SELECT 1",
        "EXPLAIN (, ANALYZE) SELECT 1",
        "EXPLAIN (ANALYZE BUFFERS) SELECT 1",
        "EXPLAIN (UNKNOWN_OPT) SELECT 1",
        "EXPLAIN (ANALYZE MAYBE) SELECT 1",
        "EXPLAIN (FORMAT CSV) SELECT 1",
        "EXPLAIN (FORMAT) SELECT 1",
        "EXPLAIN (ANALYZE SELECT 1",
        "EXPLAIN VERBOSE ANALYZE SELECT 1",
        "EXPLAIN ANALYZE (BUFFERS) SELECT 1",
        "EXPLAIN (ANALYZE) VERBOSE SELECT 1",
      ]) {
        expect(validateSql(sql, false, "postgres"), sql).toEqual({
          ok: false,
          reason: "看不懂这种写法，未执行",
        });
      }
      expect(
        validateSql("EXPLAIN SELECT 1; DROP TABLE admin.admin_roles", false, "postgres"),
      ).toEqual({
        ok: false,
        reason: "Multi-statement SQL is not allowed",
      });
    });

    it("allows PG read-only queries: VALUES, TABLE, SHOW, WITH ORDINALITY, LATERAL, pg_stat_activity, pg_locks, pg_settings, current_setting", () => {
      for (const sql of [
        "VALUES (1, 'a'), (2, 'b')",
        "TABLE admin.admin_roles",
        "SHOW work_mem",
        "SHOW ALL",
        "SELECT current_setting('work_mem')",
        "SELECT name, setting FROM pg_settings WHERE name = 'work_mem'",
        "SELECT * FROM unnest(ARRAY['a', 'b']) WITH ORDINALITY AS t(val, ord)",
        "SELECT r.id, x.v FROM admin.admin_roles r, LATERAL (SELECT r.name AS v) x",
        "SELECT pid, state FROM pg_stat_activity LIMIT 5",
        "SELECT locktype, mode FROM pg_locks LIMIT 5",
        "/* leading comment */ SELECT '; not multi'",
        "-- leading comment\nSELECT $$a; b$$ AS s",
        "(SELECT 1) UNION ALL (SELECT 2)",
        "((SELECT 1))",
        "(WITH c AS (SELECT 1) SELECT * FROM c)",
        "(VALUES (1, 'a')) UNION ALL (VALUES (2, 'b'))",
        "(TABLE admin.admin_roles) LIMIT 2",
      ]) {
        expect(validateSql(sql, false, "postgres"), sql).toEqual({ ok: true });
      }

      for (const sql of [
        "()",
        "(( ))",
        "(INSERT INTO admin.admin_roles (name) VALUES ('x'))",
        "(DELETE FROM admin.admin_roles WHERE id = 1)",
        "(SHOW ALL)",
        "(EXPLAIN SELECT 1)",
        "CHECKSUM TABLE admin.admin_roles",
      ]) {
        expect(validateSql(sql, false, "postgres").ok, sql).toBe(false);
      }
    });

    it("blocks PG SET, ALTER SYSTEM, set_config() including schema-qualified/quoted, and comment-hidden writes", () => {
      for (const sql of [
        "SET work_mem = '64MB'",
        "ALTER SYSTEM SET work_mem = '64MB'",
        "SELECT set_config('work_mem', '64MB', false)",
        "SELECT pg_catalog.set_config('work_mem', '64MB', false)",
        'SELECT "pg_catalog"."set_config"(\'work_mem\', \'64MB\', false)',
        'SELECT "set_config"(\'work_mem\', \'64MB\', false)',
        "SELECT pg_catalog . set_config /* c */ ('work_mem', '64MB', false)",
        "/* comment */ INSERT INTO admin.admin_roles (name) VALUES ('x')",
        "-- comment\nDELETE FROM admin.admin_roles WHERE id = 1",
        "/* outer /* nested */ comment */ UPDATE admin.admin_roles SET name = 'x'",
        // Lexer bypasses: \r ends PG -- comments; non-ASCII ident + $$; non-ASCII dollar tags
        "SELECT 1 --\r; COMMIT; INSERT INTO t VALUES (9)",
        "SELECT 1 AS é$$; COMMIT; INSERT INTO t VALUES (9); SELECT 1 AS é$$",
        "SELECT $é$'$é$; COMMIT; INSERT INTO t VALUES (9); --'",
        "SELECT 1 AS \u00a0$$; COMMIT; INSERT INTO t VALUES (9); SELECT 1 AS \u00a0$$",
        "SELECT $\u00a0$'$\u00a0$; COMMIT; INSERT INTO t VALUES (9); --'",
        // PG \v whitespace and Unicode escape identifiers bypassing set_config()
        "SELECT set_config\v('work_mem', '64MB', false)",
        'SELECT U&"set\\005fconfig"(\'work_mem\', \'64MB\', false)',
        'SELECT u&"set\\+00005fconfig"(\'work_mem\', \'64MB\', false)',
        'SELECT U&"set!005fconfig" UESCAPE \'!\'(\'work_mem\', \'64MB\', false)',
      ]) {
        expect(validateSql(sql, false, "postgres").ok, sql).toBe(false);
      }

      // Single-statement benign non-ASCII identifiers, dollar tags, \v whitespace, and U&"" remain allowed
      for (const sql of [
        "SELECT 1 AS é$$",
        "SELECT $é$a; b$é$ AS s",
        "SELECT\v1 AS v",
        'SELECT U&"my_col" FROM admin.admin_roles',
        "SELECT 1 --\r+ 2 AS v",
      ]) {
        expect(validateSql(sql, false, "postgres"), sql).toEqual({ ok: true });
      }
    });

    it("rejects unparseable PG syntax with exact Chinese message and does NOT fall back to MySQL", () => {
      expect(validateSql("FROBNICATE TABLE admin.admin_roles", false, "postgres")).toEqual({
        ok: false,
        reason: "看不懂这种写法，未执行",
      });
      expect(validateSql("SELECT 'unterminated", false, "postgres")).toEqual({
        ok: false,
        reason: "看不懂这种写法，未执行",
      });
    });

    it("still blocks INSERT/UPDATE/DELETE/DROP/TRUNCATE and multi-statement on read-only postgres", () => {
      expect(validateSql("INSERT INTO admin.admin_roles (name) VALUES ('x')", false, "postgres").ok).toBe(false);
      expect(validateSql("UPDATE admin.admin_roles SET name = 'x' WHERE id = 1", false, "postgres").ok).toBe(false);
      expect(validateSql("DELETE FROM admin.admin_roles WHERE id = 1", false, "postgres").ok).toBe(false);
      expect(validateSql("DROP TABLE admin.admin_roles", false, "postgres").ok).toBe(false);
      expect(validateSql("TRUNCATE TABLE admin.admin_roles", false, "postgres").ok).toBe(false);
      expect(validateSql("SELECT 1; DROP TABLE admin.admin_roles", false, "postgres").ok).toBe(false);
    });

    it("keeps DROP/TRUNCATE blocked and preserves 0.1.9 MySQL-parser allowWrite behavior", () => {
      expect(validateSql("DROP TABLE admin.admin_roles", true, "postgres").ok).toBe(false);
      expect(validateSql("TRUNCATE TABLE admin.admin_roles", true, "postgres").ok).toBe(false);
      expect(validateSql("INSERT INTO admin.admin_roles (name) VALUES ('x')", true, "postgres")).toEqual({
        ok: true,
      });
      // allowWrite keeps 0.1.9 behavior (MySQL parser, old error message)
      expect(validateSql("SELECT now()::date AS d", true, "postgres")).toEqual({
        ok: false,
        reason: "Could not parse SQL; rejected so DROP/TRUNCATE stay blocked.",
      });
    });

  });

  describe("clickhouse read-only dialect", () => {
    it("allows SELECT, WITH, SHOW, DESCRIBE/DESC, EXISTS, system tables, FINAL, PREWHERE, ARRAY JOIN, and config views", () => {
      for (const sql of [
        "SELECT 1",
        "SELECT now()::Date AS d",
        "SELECT * FROM events FINAL PREWHERE id > 10",
        "SELECT id, tag FROM events ARRAY JOIN tags AS tag",
        "SELECT id, tag FROM events LEFT ARRAY JOIN tags AS tag",
        "WITH c AS (SELECT id FROM events) SELECT count() FROM c",
        "SHOW TABLES",
        "SHOW DATABASES",
        "SHOW CREATE TABLE events",
        "SHOW PROCESSES",
        "SHOW SETTINGS",
        "SHOW SETTINGS LIKE 'readonly'",
        "DESCRIBE TABLE events",
        "DESC events",
        "EXISTS TABLE events",
        "EXISTS DATABASE default",
        "SELECT name, value FROM system.settings WHERE name = 'readonly'",
        "SELECT name, value FROM system.server_settings LIMIT 5",
        "SELECT database, name FROM system.tables LIMIT 5",
        "/* leading comment */ SELECT '; not multi' AS s",
        "-- leading comment\nSELECT 1;",
        "(SELECT 1) UNION ALL (SELECT 2)",
        "((SELECT 1))",
        "(WITH c AS (SELECT 1) SELECT * FROM c)",
      ]) {
        expect(validateSql(sql, false, "clickhouse"), sql).toEqual({ ok: true });
      }

      for (const sql of [
        "()",
        "(INSERT INTO events VALUES (1, 'a', []))",
        "(SHOW TABLES)",
        "(EXPLAIN SELECT 1)",
        "CHECKSUM TABLE events",
      ]) {
        expect(validateSql(sql, false, "clickhouse").ok, sql).toBe(false);
      }
    });

    it("allows all ClickHouse EXPLAIN variants for SELECT/WITH and rejects DML/DDL/nested/malformed EXPLAIN", () => {
      for (const sql of [
        "EXPLAIN SELECT * FROM events",
        "EXPLAIN AST SELECT * FROM events",
        "EXPLAIN SYNTAX SELECT * FROM events",
        "EXPLAIN QUERY TREE SELECT * FROM events",
        "EXPLAIN PLAN SELECT * FROM events",
        "EXPLAIN PLAN header = 1, actions = 1 SELECT * FROM events",
        "EXPLAIN PIPELINE graph = 1 SELECT * FROM events",
        "EXPLAIN ESTIMATE SELECT * FROM events",
        "EXPLAIN PLAN WITH c AS (SELECT 1) SELECT * FROM c",
        "EXPLAIN CURRENT TRANSACTION",
        "EXPLAIN (SELECT 1) UNION ALL (SELECT 2)",
        "EXPLAIN ((SELECT 1))",
        "EXPLAIN PLAN (SELECT 1) UNION ALL (SELECT 2)",
        "EXPLAIN PLAN header = 1 (SELECT 1) UNION ALL (SELECT 2)",
        "EXPLAIN AST (SELECT 1) UNION ALL (SELECT 2)",
      ]) {
        expect(validateSql(sql, false, "clickhouse"), sql).toEqual({ ok: true });
      }

      for (const sql of [
        "EXPLAIN INSERT INTO events VALUES (1)",
        "EXPLAIN (INSERT INTO events VALUES (1))",
        "EXPLAIN PLAN (DROP TABLE events)",
        "EXPLAIN ()",
        "EXPLAIN (SHOW TABLES)",
        "EXPLAIN DROP TABLE events",
        "EXPLAIN CREATE TABLE t (id UInt32) ENGINE = Memory",
        "EXPLAIN ALTER TABLE events DELETE WHERE id = 1",
        "EXPLAIN EXPLAIN SELECT 1",
        "EXPLAIN PLAN EXPLAIN SELECT 1",
        "EXPLAIN AST EXPLAIN SELECT 1",
        "EXPLAIN PLAN header = 1, SELECT 1",
        "EXPLAIN UNKNOWN_KIND SELECT 1",
        "EXPLAIN",
        "EXPLAIN ;",
      ]) {
        expect(validateSql(sql, false, "clickhouse").ok, sql).toBe(false);
      }
    });

    it("blocks ClickHouse writes, DDL, SET, SYSTEM, KILL, ATTACH/DETACH/OPTIMIZE, comment-hidden writes, INTO OUTFILE, and multi-statement", () => {
      for (const sql of [
        "INSERT INTO events VALUES (1, 'a')",
        "ALTER TABLE events UPDATE name = 'x' WHERE id = 1",
        "ALTER TABLE events DELETE WHERE id = 1",
        "DELETE FROM events WHERE id = 1",
        "CREATE TABLE t2 (id UInt32) ENGINE = Memory",
        "DROP TABLE events",
        "TRUNCATE TABLE events",
        "RENAME TABLE events TO events2",
        "SET max_threads = 1",
        "SET readonly = 0",
        "SYSTEM RELOAD DICTIONARIES",
        "KILL QUERY WHERE query_id = '1'",
        "OPTIMIZE TABLE events FINAL",
        "ATTACH TABLE events",
        "DETACH TABLE events",
        "SELECT * FROM events INTO OUTFILE '/tmp/ch_pwn'",
        "SELECT * FROM events INTO /* c */ OUTFILE '/tmp/ch_pwn'",
        "/* comment */ INSERT INTO events VALUES (1, 'a')",
        "-- comment\nDROP TABLE events",
        "SELECT 1; DROP TABLE events",
        "SELECT 1; /* c */ SELECT 2",
        "SELECT 'unterminated",
        "FROBNICATE TABLE events",
        // ClickHouse lexer alignment: nested block comments, # / #! comments, heredoc strings, backslash-escaped idents, Unicode ws
        "SELECT 1 /* /* */ ' */ INTO OUTFILE '/tmp/ch_pwn' /* ' */",
        "SELECT 1 # '\n INTO OUTFILE '/tmp/ch_pwn' -- '",
        "SELECT 1 #! '\n INTO OUTFILE '/tmp/ch_pwn' -- '",
        "SELECT $$'$$ INTO OUTFILE '/tmp/ch_pwn' -- '",
        "SELECT $é$'$é$ INTO OUTFILE '/tmp/ch_pwn' -- '",
        'SELECT 1 AS "a\\" \' " INTO OUTFILE \'/tmp/ch_pwn\' -- \'',
        "SELECT 1 AS `a\\` ' ` INTO OUTFILE '/tmp/ch_pwn' -- '",
        "SELECT 1 INTO\u200bOUTFILE '/tmp/ch_pwn'",
      ]) {
        expect(validateSql(sql, false, "clickhouse").ok, sql).toBe(false);
      }

      // Benign ClickHouse lexical forms remain allowed
      for (const sql of [
        "SELECT /* /* nested */ */ 1 AS v",
        "SELECT 1 # comment\n+ 2 AS v",
        "SELECT 1 #! shebang\n+ 2 AS v",
        "SELECT $$a; b$$ AS s",
        "SELECT $é$a; b$é$ AS s",
        'SELECT 1 AS "a\\"b"',
        "SELECT 1 AS `a\\`b`",
        "SELECT\u00a01 AS v",
        "\ufeffSELECT 1 AS v",
      ]) {
        expect(validateSql(sql, false, "clickhouse"), sql).toEqual({ ok: true });
      }
    });
  });

  describe("mysql read-only dialect", () => {
    it("allows SELECT, WITH, VALUES, TABLE, SHOW family, DESC/DESCRIBE, window/JSON/hints, and config views", () => {
      for (const sql of [
        "SELECT * FROM users",
        "WITH c AS (SELECT id FROM users) SELECT count(*) FROM c",
        "VALUES ROW(1, 'a'), ROW(2, 'b')",
        "TABLE users",
        "SHOW TABLES",
        "SHOW PROCESSLIST",
        "SHOW FULL PROCESSLIST",
        "SHOW VARIABLES",
        "SHOW GLOBAL VARIABLES",
        "SHOW GLOBAL VARIABLES LIKE 'max_connections'",
        "SHOW GLOBAL VARIABLES WHERE Variable_name = 'max_connections'",
        "SHOW SESSION VARIABLES",
        "SHOW SESSION VARIABLES LIKE 'sql_mode'",
        "SHOW SESSION VARIABLES WHERE Variable_name = 'sql_mode'",
        "SHOW STATUS",
        "SHOW GLOBAL STATUS",
        "SHOW INDEX FROM users",
        "SHOW CREATE TABLE users",
        "SHOW ENGINE INNODB STATUS",
        "SHOW TABLE STATUS",
        "SHOW GRANTS",
        "SHOW BINLOG EVENTS",
        "SHOW BINARY LOGS",
        "SHOW BINARY LOG STATUS",
        "SHOW MASTER STATUS",
        "SHOW REPLICA STATUS",
        "SHOW SLAVE STATUS",
        "DESC users",
        "DESCRIBE users",
        "SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn FROM users",
        "SELECT JSON_EXTRACT(meta, '$.role'), meta->>'$.role' FROM users",
        "SELECT * FROM JSON_TABLE('[{\"a\":1}]', '$[*]' COLUMNS(a INT PATH '$.a')) AS jt",
        "SELECT /*+ MAX_EXECUTION_TIME(1000) */ * FROM users",
        "SELECT @@max_connections, @@global.max_connections, @@session.sql_mode",
        "SELECT * FROM performance_schema.global_variables WHERE VARIABLE_NAME = 'max_connections'",
        "SELECT * FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'test'",
        "SELECT * FROM sys.version",
        "/* comment */ SELECT '; not multi' AS s",
        "# hash comment\nSELECT '/*! not executable comment */' AS s",
        "(SELECT 1) UNION ALL (SELECT 2)",
        "((SELECT 1))",
        "(WITH c AS (SELECT 1) SELECT * FROM c)",
        "(TABLE users) LIMIT 2",
        "CHECKSUM TABLE users",
        "CHECKSUM TABLES users",
        "CHECKSUM TABLE `users`",
        "CHECKSUM TABLE db.users, orders QUICK",
        "CHECKSUM TABLE users EXTENDED",
      ]) {
        expect(validateSql(sql, false, "mysql"), sql).toEqual({ ok: true });
      }

      for (const sql of [
        "()",
        "(INSERT INTO users (name) VALUES ('x'))",
        "(SHOW TABLES)",
        "(CHECKSUM TABLE users)",
        "CHECKSUM",
        "CHECKSUM TABLE",
        "CHECKSUM FOO users",
      ]) {
        expect(validateSql(sql, false, "mysql").ok, sql).toBe(false);
      }
    });

    it("allows MySQL EXPLAIN plain (incl. DML), EXPLAIN ANALYZE (query only), FORMAT=JSON/TREE, FOR CONNECTION, and rejects invalid forms", () => {
      for (const sql of [
        "EXPLAIN SELECT * FROM users",
        "EXPLAIN INSERT INTO users (name) VALUES ('a')",
        "EXPLAIN UPDATE users SET name = 'b' WHERE id = 1",
        "EXPLAIN DELETE FROM users WHERE id = 1",
        "EXPLAIN FORMAT=JSON SELECT * FROM users",
        "EXPLAIN FORMAT = TREE SELECT * FROM users",
        "EXPLAIN FORMAT=TRADITIONAL SELECT * FROM users",
        "EXPLAIN ANALYZE SELECT * FROM users",
        "EXPLAIN ANALYZE FORMAT=TREE SELECT * FROM users",
        "EXPLAIN ANALYZE WITH c AS (SELECT 1) SELECT * FROM c",
        "EXPLAIN FOR CONNECTION 42",
        "EXPLAIN FORMAT=JSON FOR CONNECTION 42",
        "EXPLAIN (SELECT 1) UNION ALL (SELECT 2)",
        "EXPLAIN ((SELECT 1))",
        "EXPLAIN FORMAT=JSON (SELECT 1) UNION ALL (SELECT 2)",
        "EXPLAIN ANALYZE (SELECT 1) UNION ALL (SELECT 2)",
        "DESCRIBE (SELECT 1) UNION ALL (SELECT 2)",
      ]) {
        expect(validateSql(sql, false, "mysql"), sql).toEqual({ ok: true });
      }

      for (const sql of [
        "EXPLAIN ANALYZE INSERT INTO users (name) VALUES ('a')",
        "EXPLAIN ANALYZE UPDATE users SET name = 'b' WHERE id = 1",
        "EXPLAIN ANALYZE DELETE FROM users WHERE id = 1",
        "EXPLAIN ANALYZE CREATE TABLE t_copy AS SELECT 1",
        "EXPLAIN (INSERT INTO users (name) VALUES ('a'))",
        "EXPLAIN ANALYZE (DELETE FROM users WHERE id = 1)",
        "EXPLAIN ()",
        "DESCRIBE (DROP TABLE users)",
        "DESCRIBE ()",
        "EXPLAIN CREATE TABLE t_copy AS SELECT 1",
        "EXPLAIN DROP TABLE users",
        "EXPLAIN EXPLAIN SELECT 1",
        "EXPLAIN FORMAT=JSON EXPLAIN SELECT 1",
        "EXPLAIN ANALYZE EXPLAIN SELECT 1",
        "EXPLAIN FORMAT=CSV SELECT 1",
        "EXPLAIN FORMAT SELECT 1",
        "EXPLAIN FOR CONNECTION abc",
        "EXPLAIN FOR CONNECTION 42 extra",
        "EXPLAIN",
        "EXPLAIN ;",
        "DESCRIBE ANALYZE INSERT INTO users (name) VALUES ('a')",
        "DESC EXPLAIN SELECT 1",
      ]) {
        expect(validateSql(sql, false, "mysql").ok, sql).toBe(false);
      }
    });

    it("blocks MySQL writes, DDL, SET/GLOBAL/PERSIST, KILL, FLUSH, OUTFILE/DUMPFILE, executable comments /*! */, and multi-statement", () => {
      for (const sql of [
        "INSERT INTO users (name) VALUES ('x')",
        "UPDATE users SET name = 'x' WHERE id = 1",
        "DELETE FROM users WHERE id = 1",
        "CREATE TABLE t2 (id INT)",
        "DROP TABLE users",
        "TRUNCATE TABLE users",
        "ALTER TABLE users ADD COLUMN x INT",
        "SET max_execution_time = 1000",
        "SET GLOBAL max_connections = 200",
        "SET PERSIST max_connections = 200",
        "SET PERSIST_ONLY max_connections = 200",
        "KILL 42",
        "KILL QUERY 42",
        "FLUSH TABLES",
        "FLUSH PRIVILEGES",
        "SELECT * FROM users INTO OUTFILE '/tmp/pwn'",
        "SELECT * FROM users INTO /* c */ DUMPFILE '/tmp/pwn'",
        "SELECT load_file('/etc/passwd')",
        "/*! INSERT INTO users (name) VALUES ('x') */",
        "/*!50000 UPDATE users SET name = 'x' */",
        "SELECT 1 /*!50000 ; DROP TABLE users */",
        "/* comment */ INSERT INTO users (name) VALUES ('x')",
        "-- comment\nDELETE FROM users WHERE id = 1",
        "# comment\nUPDATE users SET name = 'x'",
        "SELECT 1; DROP TABLE users",
        "SELECT 1; /* c */ SELECT 2",
        "SELECT 'unterminated",
        // MySQL -- comment requires ASCII whitespace/control/EOF; --1 is arithmetic, not a comment
        "SELECT 5--1 INTO OUTFILE '/tmp/leak.txt'",
        "SELECT 5--1 INTO DUMPFILE '/tmp/leak.txt'",
        "SELECT 5--\u00a01 INTO OUTFILE '/tmp/leak.txt'",
        // MySQL -- and # comments do NOT terminate on bare \r (only \n)
        "SELECT 1 -- \r'\n INTO OUTFILE '/tmp/leak.txt' -- '",
        "SELECT 1 # \r'\n INTO OUTFILE '/tmp/leak.txt' -- '",
        // No-space string literal before INTO OUTFILE
        "SELECT 'a'INTO OUTFILE '/tmp/leak.txt'",
        // Scientific-notation number immediately before INTO OUTFILE / DUMPFILE (raw-text check)
        "SELECT 1e5INTO OUTFILE '/tmp/leak3.txt'",
        "SELECT 1.5e1INTO OUTFILE '/tmp/leak4.txt'",
        "SELECT 1e5INTO DUMPFILE '/tmp/leak_dump.txt'",
        "SELECT 1.5e1INTO DuMpFiLe '/tmp/leak_dump2.txt'",
        "SELECT 1e5INTO OuTfIlE '/tmp/leak_case.txt'",
        "SELECT 1e5INTO /* c */ OUTFILE '/tmp/leak_cmt.txt'",
        "SELECT 1e5INTO\nOUTFILE '/tmp/leak_nl.txt'",
        "SELECT 1 INTO /* c */ DUMPFILE '/tmp/leak_cmt_d.txt'",
        "SELECT 1 INTO\nDUMPFILE '/tmp/leak_nl_d.txt'",
        "SELECT LoAd_FiLe('/etc/passwd')",
        "LOAD DATA INFILE '/tmp/x' INTO TABLE users",
        "LoAd /* c */ DaTa INFILE '/tmp/x' INTO TABLE users",
        "LOAD XML INFILE '/tmp/x' INTO TABLE users",
        "LoAd\nXmL INFILE '/tmp/x' INTO TABLE users",
      ]) {
        expect(validateSql(sql, false, "mysql").ok, sql).toBe(false);
      }

      // Error message explicitly identifies which file I/O keyword was matched
      expect(validateSql("SELECT 1e5INTO OuTfIlE '/tmp/leak3.txt'", false, "mysql")).toEqual({
        ok: false,
        reason: 'File I/O keyword "OUTFILE" is not allowed in MySQL read-only mode.',
      });
      expect(validateSql("SELECT 1e5INTO DuMpFiLe '/tmp/leak.txt'", false, "mysql")).toEqual({
        ok: false,
        reason: 'File I/O keyword "DUMPFILE" is not allowed in MySQL read-only mode.',
      });
      expect(validateSql("SELECT LoAd_FiLe('/etc/passwd')", false, "mysql")).toEqual({
        ok: false,
        reason: 'File I/O keyword "LOAD_FILE" is not allowed in MySQL read-only mode.',
      });
      expect(validateSql("LOAD /* c */ DATA INFILE '/tmp/x' INTO TABLE users", false, "mysql")).toEqual({
        ok: false,
        reason: 'File I/O keyword "LOAD DATA" is not allowed in MySQL read-only mode.',
      });
      expect(validateSql("LOAD XML INFILE '/tmp/x' INTO TABLE users", false, "mysql")).toEqual({
        ok: false,
        reason: 'File I/O keyword "LOAD XML" is not allowed in MySQL read-only mode.',
      });
      // String containing standalone keyword is intentionally rejected on MySQL read-only,
      // while PG, ClickHouse, and allowWrite remain unchanged
      expect(validateSql("SELECT 'OUTFILE' AS s", false, "mysql")).toEqual({
        ok: false,
        reason: 'File I/O keyword "OUTFILE" is not allowed in MySQL read-only mode.',
      });
      expect(validateSql("SELECT 'OUTFILE' AS s", false, "postgres")).toEqual({ ok: true });
      expect(validateSql("SELECT 'OUTFILE' AS s", false, "clickhouse")).toEqual({ ok: true });
      expect(validateSql("SELECT 'OUTFILE' AS s", true, "mysql")).toEqual({ ok: true });

      // Longer identifiers containing keyword substrings, --1 arithmetic, and \v whitespace remain allowed
      for (const sql of [
        "SELECT 5--1 AS v",
        "SELECT\v1 AS v",
        "SELECT 1 --\vcomment\n",
        "SELECT outfile_name, my_outfile, dumpfile_path, load_file_name, load_data_flag, load_xml_col FROM users",
      ]) {
        expect(validateSql(sql, false, "mysql"), sql).toEqual({ ok: true });
      }
    });
  });
});
