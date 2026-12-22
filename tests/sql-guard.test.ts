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

    it("allows leading EXPLAIN on a single PG SELECT (case/whitespace insensitive) and rejects invalid forms", () => {
      // Valid single SELECT after leading EXPLAIN
      expect(validateSql("EXPLAIN SELECT * FROM admin.admin_roles", false, "postgres")).toEqual({
        ok: true,
      });
      expect(
        validateSql(
          "  explain\n\tSELECT count(*) FILTER (WHERE id > 1) AS n FROM admin.admin_roles",
          false,
          "postgres",
        ),
      ).toEqual({ ok: true });
      expect(
        validateSql("EXPLAIN WITH c AS (SELECT 1) SELECT * FROM c", false, "postgres"),
      ).toEqual({ ok: true });
      expect(validateSql("EXPLAIN SELECT now()::date AS d;", false, "postgres")).toEqual({
        ok: true,
      });

      // Rejected non-SELECT statements after EXPLAIN
      for (const sql of [
        "EXPLAIN INSERT INTO admin.admin_roles (name) VALUES ('x')",
        "EXPLAIN UPDATE admin.admin_roles SET name = 'x' WHERE id = 1",
        "EXPLAIN DELETE FROM admin.admin_roles WHERE id = 1",
        "EXPLAIN DROP TABLE admin.admin_roles",
        "EXPLAIN TRUNCATE TABLE admin.admin_roles",
        "EXPLAIN SHOW search_path",
      ]) {
        expect(validateSql(sql, false, "postgres").ok).toBe(false);
      }

      // Rejected options, ANALYZE, nested EXPLAIN, bare EXPLAIN, and multi-statement
      for (const sql of [
        "EXPLAIN ANALYZE SELECT 1",
        "EXPLAIN (ANALYZE, BUFFERS) SELECT 1",
        "EXPLAIN (COSTS false) SELECT 1",
        "EXPLAIN(ANALYZE) SELECT 1",
        "EXPLAIN EXPLAIN SELECT 1",
        "EXPLAIN",
        "EXPLAIN ;",
      ]) {
        expect(validateSql(sql, false, "postgres")).toEqual({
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

    it("rejects unparseable PG syntax with exact Chinese message and does NOT fall back to MySQL", () => {
      expect(validateSql("FROBNICATE TABLE admin.admin_roles", false, "postgres")).toEqual({
        ok: false,
        reason: "看不懂这种写法，未执行",
      });
      expect(
        validateSql("SELECT JSON_TABLE(@x, '$[*]' COLUMNS(v INT PATH '$')) AS j", false, "postgres"),
      ).toEqual({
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

    it("keeps mysql and clickhouse behavior unchanged (still MySQL dialect and old messages)", () => {
      for (const dbType of ["mysql", "clickhouse"] as const) {
        expect(validateSql("SELECT now()::date AS d", false, dbType)).toEqual({
          ok: false,
          reason: "Could not parse SQL. Only SELECT, SHOW, DESCRIBE, EXPLAIN are allowed.",
        });
        expect(validateSql("SELECT now() AT TIME ZONE 'UTC' AS d", false, dbType)).toEqual({
          ok: false,
          reason: "Could not parse SQL. Only SELECT, SHOW, DESCRIBE, EXPLAIN are allowed.",
        });
        expect(
          validateSql("SELECT count(*) FILTER (WHERE id > 1) AS n FROM admin.admin_roles", false, dbType),
        ).toEqual({
          ok: false,
          reason: "Could not parse SQL. Only SELECT, SHOW, DESCRIBE, EXPLAIN are allowed.",
        });
        expect(validateSql("EXPLAIN SELECT * FROM users", false, dbType)).toEqual({ ok: true });
        expect(validateSql("SHOW TABLES", false, dbType)).toEqual({ ok: true });
      }
    });
  });
});
