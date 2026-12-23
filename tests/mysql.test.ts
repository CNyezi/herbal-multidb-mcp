import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "../src/types.js";

type QueryReturn = [unknown, unknown];

interface ConnScript {
  onQuery?: (sql: string) => Promise<QueryReturn>;
  emitErrorDuringQuery?: Error;
}

const poolOpts: Array<Record<string, unknown>> = [];
const poolQueries: string[] = [];
const getConnectionCalls: number[] = [];
const connEvents: Array<{
  queries: string[];
  released: number;
  destroyed: number;
  errorListenerCount: number;
  removedErrorListeners: number;
}> = [];
let nextConnectError: Error | null = null;
let nextConnScript: ConnScript = {};

function makeMockConn(script: ConnScript) {
  const listeners = new Map<string, Array<(err: Error) => void>>();
  const record = {
    queries: [] as string[],
    released: 0,
    destroyed: 0,
    errorListenerCount: 0,
    removedErrorListeners: 0,
  };
  connEvents.push(record);

  return {
    on(event: string, fn: (err: Error) => void) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      if (event === "error") record.errorListenerCount += 1;
    },
    removeListener(event: string, fn: (err: Error) => void) {
      const list = listeners.get(event) ?? [];
      const next = list.filter((item) => item !== fn);
      listeners.set(event, next);
      if (event === "error" && next.length !== list.length) {
        record.removedErrorListeners += 1;
      }
    },
    async query(sql: string): Promise<QueryReturn> {
      record.queries.push(sql);
      if (
        script.emitErrorDuringQuery &&
        sql !== "START TRANSACTION READ ONLY" &&
        sql !== "ROLLBACK"
      ) {
        for (const fn of listeners.get("error") ?? []) {
          fn(script.emitErrorDuringQuery);
        }
      }
      if (script.onQuery) {
        return script.onQuery(sql);
      }
      return [[{ ok: 1 }], [{ name: "ok" }]];
    },
    release() {
      record.released += 1;
    },
    destroy() {
      record.destroyed += 1;
    },
  };
}

vi.mock("mysql2/promise", () => ({
  default: {
    createPool: (opts: Record<string, unknown>) => {
      poolOpts.push(opts);
      return {
        async getConnection() {
          getConnectionCalls.push(1);
          if (nextConnectError) {
            const err = nextConnectError;
            nextConnectError = null;
            throw err;
          }
          const script = nextConnScript;
          nextConnScript = {};
          return makeMockConn(script);
        },
        async query(sql: string): Promise<QueryReturn> {
          poolQueries.push(sql);
          return [[{ ok: 1 }], [{ name: "ok" }]];
        },
        async end() {},
      };
    },
  },
}));

const { queryMysql, closeMysqlPools } = await import("../src/drivers/mysql.js");

const baseConfig: ConnectionConfig = {
  type: "mysql",
  host: "127.0.0.1",
  port: 3306,
};

function mysqlError(
  message: string,
  errno: number,
  sqlState: string,
  opts: { code?: string; fatal?: boolean } = {},
): Error & { errno: number; sqlState: string; code?: string; fatal?: boolean } {
  return Object.assign(new Error(message), { errno, sqlState, ...opts });
}

describe("mysql TLS wiring", () => {
  beforeEach(async () => {
    poolOpts.length = 0;
    poolQueries.length = 0;
    getConnectionCalls.length = 0;
    connEvents.length = 0;
    nextConnectError = null;
    nextConnScript = {};
    await closeMysqlPools();
  });

  it("omits ssl by default", async () => {
    await queryMysql("test:mysql-plain", baseConfig, "SELECT 1");
    expect(poolOpts.at(-1)?.ssl).toBeUndefined();
  });

  it("enables ssl with verification by default when tls is true", async () => {
    await queryMysql("test:mysql-tls", { ...baseConfig, tls: true }, "SELECT 1");
    expect(poolOpts.at(-1)?.ssl).toEqual({ rejectUnauthorized: true });
  });

  it("skips verification only when tlsRejectUnauthorized is explicitly false", async () => {
    await queryMysql(
      "test:mysql-tls-insecure",
      { ...baseConfig, tls: true, tlsRejectUnauthorized: false },
      "SELECT 1",
    );
    expect(poolOpts.at(-1)?.ssl).toEqual({ rejectUnauthorized: false });
  });
});

describe("mysql read-only transaction guard", () => {
  beforeEach(async () => {
    poolOpts.length = 0;
    poolQueries.length = 0;
    getConnectionCalls.length = 0;
    connEvents.length = 0;
    nextConnectError = null;
    nextConnScript = {};
    await closeMysqlPools();
  });

  it("runs read-only queries on one dedicated connection with START TRANSACTION READ ONLY and ROLLBACK", async () => {
    const res = await queryMysql("test:mysql-ro", baseConfig, "SELECT 1 AS ok");
    expect(res).toEqual({ columns: ["ok"], rows: [{ ok: 1 }], rowCount: 1 });
    expect(poolQueries).toEqual([]);
    expect(getConnectionCalls).toHaveLength(1);
    expect(connEvents[0].queries).toEqual([
      "START TRANSACTION READ ONLY",
      "SELECT 1 AS ok",
      "ROLLBACK",
    ]);
    expect(connEvents[0].released).toBe(1);
    expect(connEvents[0].destroyed).toBe(0);
    expect(connEvents[0].removedErrorListeners).toBe(connEvents[0].errorListenerCount);
  });

  it("does not fall back to pool.query or retry when pool.getConnection fails", async () => {
    nextConnectError = new Error("connect ETIMEDOUT");
    await expect(queryMysql("test:mysql-connect-fail", baseConfig, "SELECT 1")).rejects.toThrow(
      "ETIMEDOUT",
    );
    expect(getConnectionCalls).toHaveLength(1);
    expect(poolQueries).toEqual([]);
    expect(connEvents).toHaveLength(0);
  });

  it("destroys connection and does not run user SQL or fall back when START TRANSACTION READ ONLY fails", async () => {
    nextConnScript = {
      onQuery: async (sql) => {
        if (sql === "START TRANSACTION READ ONLY") throw new Error("read only tx unsupported");
        return [[], []];
      },
    };
    await expect(queryMysql("test:mysql-start-fail", baseConfig, "SELECT 1")).rejects.toThrow(
      "read only tx unsupported",
    );
    expect(poolQueries).toEqual([]);
    expect(connEvents[0].queries).toEqual(["START TRANSACTION READ ONLY"]);
    expect(connEvents[0].destroyed).toBe(1);
    expect(connEvents[0].released).toBe(0);
    expect(connEvents[0].removedErrorListeners).toBe(connEvents[0].errorListenerCount);
  });

  it("rolls back and releases connection on recoverable MySQL server error without retrying", async () => {
    nextConnScript = {
      onQuery: async (sql) => {
        if (sql === "INSERT INTO t VALUES (1)") {
          throw mysqlError(
            "Cannot execute statement in a READ ONLY transaction.",
            1792,
            "25006",
            { code: "ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION" },
          );
        }
        return [[], []];
      },
    };
    await expect(
      queryMysql("test:mysql-ro-err", baseConfig, "INSERT INTO t VALUES (1)"),
    ).rejects.toThrow("READ ONLY transaction");
    expect(connEvents[0].queries).toEqual([
      "START TRANSACTION READ ONLY",
      "INSERT INTO t VALUES (1)",
      "ROLLBACK",
    ]);
    expect(connEvents[0].released).toBe(1);
    expect(connEvents[0].destroyed).toBe(0);
  });

  it("rolls back and releases connection on MySQL max_execution_time error (3024)", async () => {
    nextConnScript = {
      onQuery: async (sql) => {
        if (sql === "SELECT SLEEP(5)") {
          throw mysqlError(
            "Query execution was interrupted, maximum statement execution time exceeded",
            3024,
            "HY000",
            { code: "ER_QUERY_INTERRUPTED" },
          );
        }
        return [[], []];
      },
    };
    await expect(queryMysql("test:mysql-max-time", baseConfig, "SELECT SLEEP(5)")).rejects.toThrow(
      "maximum statement execution time exceeded",
    );
    expect(connEvents[0].queries).toEqual([
      "START TRANSACTION READ ONLY",
      "SELECT SLEEP(5)",
      "ROLLBACK",
    ]);
    expect(connEvents[0].released).toBe(1);
    expect(connEvents[0].destroyed).toBe(0);
  });

  it("destroys connection and preserves original error when ROLLBACK fails after query error", async () => {
    nextConnScript = {
      onQuery: async (sql) => {
        if (sql === "SELECT * FROM missing") {
          throw mysqlError("Table 'missing' doesn't exist", 1146, "42S02");
        }
        if (sql === "ROLLBACK") throw new Error("rollback broken");
        return [[], []];
      },
    };
    await expect(
      queryMysql("test:mysql-rb-fail-err", baseConfig, "SELECT * FROM missing"),
    ).rejects.toThrow("Table 'missing' doesn't exist");
    expect(connEvents[0].queries).toEqual([
      "START TRANSACTION READ ONLY",
      "SELECT * FROM missing",
      "ROLLBACK",
    ]);
    expect(connEvents[0].destroyed).toBe(1);
    expect(connEvents[0].released).toBe(0);
  });

  it("destroys connection and throws rollback error when ROLLBACK fails after successful query", async () => {
    nextConnScript = {
      onQuery: async (sql) => {
        if (sql === "ROLLBACK") throw new Error("rollback failed");
        return [[{ ok: 1 }], [{ name: "ok" }]];
      },
    };
    await expect(queryMysql("test:mysql-rb-fail-ok", baseConfig, "SELECT 1")).rejects.toThrow(
      "rollback failed",
    );
    expect(connEvents[0].queries).toEqual([
      "START TRANSACTION READ ONLY",
      "SELECT 1",
      "ROLLBACK",
    ]);
    expect(connEvents[0].destroyed).toBe(1);
    expect(connEvents[0].released).toBe(0);
  });

  it("destroys connection without hanging on ROLLBACK on non-server timeout/network error", async () => {
    nextConnScript = {
      onQuery: async (sql) => {
        if (sql === "SELECT SLEEP(10)") throw new Error("Connection lost: timeout");
        return [[], []];
      },
    };
    await expect(
      queryMysql("test:mysql-net-timeout", baseConfig, "SELECT SLEEP(10)"),
    ).rejects.toThrow("Connection lost: timeout");
    expect(connEvents[0].queries).toEqual(["START TRANSACTION READ ONLY", "SELECT SLEEP(10)"]);
    expect(connEvents[0].destroyed).toBe(1);
    expect(connEvents[0].released).toBe(0);
  });

  it("destroys connection without ROLLBACK on fatal/killed connection error (1927 / fatal: true)", async () => {
    nextConnScript = {
      onQuery: async (sql) => {
        if (sql === "SELECT 1") {
          throw mysqlError("Connection was killed", 1927, "70100", { fatal: true });
        }
        return [[], []];
      },
    };
    await expect(queryMysql("test:mysql-killed", baseConfig, "SELECT 1")).rejects.toThrow(
      "Connection was killed",
    );
    expect(connEvents[0].queries).toEqual(["START TRANSACTION READ ONLY", "SELECT 1"]);
    expect(connEvents[0].destroyed).toBe(1);
    expect(connEvents[0].released).toBe(0);
  });

  it("destroys connection and fails when error event fires while checked out", async () => {
    nextConnScript = {
      emitErrorDuringQuery: new Error("socket closed"),
    };
    await expect(
      queryMysql("test:mysql-conn-err-evt", baseConfig, "SELECT 1"),
    ).rejects.toThrow("socket closed");
    expect(connEvents[0].queries).toEqual(["START TRANSACTION READ ONLY", "SELECT 1"]);
    expect(connEvents[0].destroyed).toBe(1);
    expect(connEvents[0].released).toBe(0);
    expect(connEvents[0].removedErrorListeners).toBe(connEvents[0].errorListenerCount);
  });

  it("keeps allowWrite behavior unchanged using pool.query directly", async () => {
    const res = await queryMysql(
      "test:mysql-rw",
      { ...baseConfig, allowWrite: true },
      "INSERT INTO t VALUES (1)",
    );
    expect(res).toEqual({ columns: ["ok"], rows: [{ ok: 1 }], rowCount: 1 });
    expect(getConnectionCalls).toHaveLength(0);
    expect(poolQueries).toEqual(["INSERT INTO t VALUES (1)"]);
  });
});
