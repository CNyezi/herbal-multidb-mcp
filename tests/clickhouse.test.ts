import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "../src/types.js";

const clientOpts: Array<Record<string, unknown>> = [];
const queryCalls: Array<Record<string, unknown>> = [];
let nextQueryError: Error | null = null;
let nextTextResult = "SelectWithUnionQuery (children 1)\n  SelectQuery";

vi.mock("@clickhouse/client", () => ({
  createClient: (opts: Record<string, unknown>) => {
    clientOpts.push(opts);
    return {
      query: async (params: Record<string, unknown>) => {
        queryCalls.push(params);
        if (nextQueryError) {
          const err = nextQueryError;
          nextQueryError = null;
          throw err;
        }
        return {
          json: async () => [{ ok: 1 }],
          text: async () => nextTextResult,
        };
      },
      close: async () => {},
    };
  },
}));

const { queryClickHouse, listTablesClickHouse, describeTableClickHouse, closeClickHousePools } =
  await import("../src/drivers/clickhouse.js");

const baseConfig: ConnectionConfig = {
  type: "clickhouse",
  host: "127.0.0.1",
  port: 8123,
};

describe("clickhouse TLS wiring", () => {
  beforeEach(async () => {
    clientOpts.length = 0;
    queryCalls.length = 0;
    nextQueryError = null;
    await closeClickHousePools();
  });

  it("uses http and no agent override by default", async () => {
    await queryClickHouse("test:ch-plain", baseConfig, "SELECT 1");
    const opts = clientOpts.at(-1);
    expect(opts?.url).toBe("http://127.0.0.1:8123");
    expect(opts?.http_agent).toBeUndefined();
  });

  it("uses https when tls is true", async () => {
    await queryClickHouse("test:ch-tls", { ...baseConfig, tls: true }, "SELECT 1");
    const opts = clientOpts.at(-1);
    expect(opts?.url).toBe("https://127.0.0.1:8123");
    expect(opts?.http_agent).toBeUndefined();
  });

  it("adds an insecure http_agent only when tlsRejectUnauthorized is explicitly false", async () => {
    await queryClickHouse(
      "test:ch-tls-insecure",
      { ...baseConfig, tls: true, tlsRejectUnauthorized: false },
      "SELECT 1",
    );
    const opts = clientOpts.at(-1);
    expect(opts?.url).toBe("https://127.0.0.1:8123");
    expect(opts?.http_agent).toBeDefined();
  });
});

describe("clickhouse read-only guard", () => {
  beforeEach(async () => {
    clientOpts.length = 0;
    queryCalls.length = 0;
    nextQueryError = null;
    await closeClickHousePools();
  });

  it("enforces clickhouse_settings.readonly = '1' on every read-only query, listTables, and describeTable", async () => {
    await queryClickHouse("test:ch-ro", baseConfig, "SELECT 1");
    await listTablesClickHouse("test:ch-ro", baseConfig);
    await describeTableClickHouse("test:ch-ro", baseConfig, "events");

    expect(queryCalls).toHaveLength(3);
    for (const call of queryCalls) {
      expect(call.clickhouse_settings).toEqual({ readonly: "1" });
    }
  });

  it("does not retry or downgrade when read-only query fails", async () => {
    nextQueryError = new Error("Cannot execute query in readonly mode.");
    await expect(
      queryClickHouse("test:ch-ro-fail", baseConfig, "INSERT INTO t VALUES (1)"),
    ).rejects.toThrow("readonly mode");
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0].clickhouse_settings).toEqual({ readonly: "1" });
  });

  it("uses TabSeparatedRaw and readonly='1' for EXPLAIN AST and returns structured explain rows", async () => {
    nextTextResult = "SelectWithUnionQuery (children 1)\n  SelectQuery\n";
    const res = await queryClickHouse("test:ch-ast", baseConfig, "EXPLAIN AST SELECT 1");
    expect(queryCalls[0].format).toBe("TabSeparatedRaw");
    expect(queryCalls[0].clickhouse_settings).toEqual({ readonly: "1" });
    expect(res).toEqual({
      columns: ["explain"],
      rows: [
        { explain: "SelectWithUnionQuery (children 1)" },
        { explain: "  SelectQuery" },
      ],
      rowCount: 2,
    });
  });

  it("adapts bare SHOW [CHANGED] SETTINGS in read-only mode without altering LIKE, profiles, quotes, multi-statement, or allowWrite", async () => {
    await queryClickHouse("test:ch-show", baseConfig, "SHOW SETTINGS");
    await queryClickHouse("test:ch-show", baseConfig, "  show\n\tSETTINGS ; ");
    await queryClickHouse("test:ch-show", baseConfig, "/* c */ SHOW\nCHANGED\tSETTINGS; -- end");
    await queryClickHouse("test:ch-show", baseConfig, "SHOW SETTINGS LIKE 'readonly'");
    await queryClickHouse("test:ch-show", baseConfig, "SHOW SETTINGS ILIKE '%read%'");
    await queryClickHouse("test:ch-show", baseConfig, "SHOW SETTINGS PROFILES");
    await queryClickHouse("test:ch-show", baseConfig, "SHOW SETTINGS; SELECT 1");
    await queryClickHouse("test:ch-show-rw", { ...baseConfig, allowWrite: true }, "SHOW SETTINGS");

    expect(queryCalls.map((c) => c.query)).toEqual([
      "SHOW SETTINGS LIKE '%'",
      "SHOW SETTINGS LIKE '%'",
      "SHOW CHANGED SETTINGS LIKE '%'",
      "SHOW SETTINGS LIKE 'readonly'",
      "SHOW SETTINGS ILIKE '%read%'",
      "SHOW SETTINGS PROFILES",
      "SHOW SETTINGS; SELECT 1",
      "SHOW SETTINGS",
    ]);
    for (let i = 0; i < 7; i++) {
      expect(queryCalls[i].clickhouse_settings).toEqual({ readonly: "1" });
    }
    expect(queryCalls[7].clickhouse_settings).toBeUndefined();
  });

  it("keeps allowWrite behavior unchanged without readonly setting", async () => {
    await queryClickHouse(
      "test:ch-rw",
      { ...baseConfig, allowWrite: true },
      "INSERT INTO t VALUES (1)",
    );
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0].clickhouse_settings).toBeUndefined();
  });
});
