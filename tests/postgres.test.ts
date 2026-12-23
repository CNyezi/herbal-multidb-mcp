import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "../src/types.js";

type QueryResultShape = {
  fields: Array<{ name: string }>;
  rows: Record<string, unknown>[];
  rowCount?: number | null;
};

interface ClientScript {
  onQuery?: (sql: string, queryMode?: string) => Promise<QueryResultShape>;
  emitErrorDuringQuery?: Error;
}

const poolOpts: Array<Record<string, unknown>> = [];
const poolQueries: string[] = [];
const connectCalls: number[] = [];
const clientEvents: Array<{
  queries: string[];
  queryArgs: Array<string | { text: string; queryMode?: string }>;
  releasedWith: Array<unknown>;
  errorListenerCount: number;
  removedErrorListeners: number;
}> = [];
let nextConnectError: Error | null = null;
let nextClientScript: ClientScript = {};

function makeMockClient(script: ClientScript) {
  const listeners = new Map<string, Array<(err: Error) => void>>();
  const record = {
    queries: [] as string[],
    queryArgs: [] as Array<string | { text: string; queryMode?: string }>,
    releasedWith: [] as unknown[],
    errorListenerCount: 0,
    removedErrorListeners: 0,
  };
  clientEvents.push(record);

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
    async query(sqlOrConfig: string | { text: string; queryMode?: string }): Promise<QueryResultShape> {
      const sql = typeof sqlOrConfig === "string" ? sqlOrConfig : sqlOrConfig.text;
      const queryMode = typeof sqlOrConfig === "string" ? undefined : sqlOrConfig.queryMode;
      record.queries.push(sql);
      record.queryArgs.push(sqlOrConfig);
      if (script.emitErrorDuringQuery && sql !== "BEGIN READ ONLY" && sql !== "ROLLBACK") {
        for (const fn of listeners.get("error") ?? []) {
          fn(script.emitErrorDuringQuery);
        }
      }
      if (script.onQuery) {
        return script.onQuery(sql, queryMode);
      }
      return { fields: [{ name: "ok" }], rows: [{ ok: 1 }], rowCount: 1 };
    },
    release(err?: unknown) {
      record.releasedWith.push(err);
    },
  };
}

vi.mock("pg", () => ({
  default: {
    Pool: class MockPool {
      constructor(opts: Record<string, unknown>) {
        poolOpts.push(opts);
      }
      async connect() {
        connectCalls.push(1);
        if (nextConnectError) {
          const err = nextConnectError;
          nextConnectError = null;
          throw err;
        }
        const script = nextClientScript;
        nextClientScript = {};
        return makeMockClient(script);
      }
      async query(sql: string): Promise<QueryResultShape> {
        poolQueries.push(sql);
        return { fields: [{ name: "ok" }], rows: [{ ok: 1 }], rowCount: 1 };
      }
      async end() {}
    },
  },
}));

const { queryPostgres, closePostgresPools } = await import("../src/drivers/postgres.js");

const baseConfig: ConnectionConfig = {
  type: "postgres",
  host: "127.0.0.1",
  port: 5432,
};

function pgError(
  message: string,
  code: string,
  severity = "ERROR",
): Error & { code: string; severity: string } {
  return Object.assign(new Error(message), { code, severity });
}

describe("postgres TLS wiring", () => {
  beforeEach(async () => {
    poolOpts.length = 0;
    poolQueries.length = 0;
    connectCalls.length = 0;
    clientEvents.length = 0;
    nextConnectError = null;
    nextClientScript = {};
    await closePostgresPools();
  });

  it("omits ssl by default", async () => {
    await queryPostgres("test:pg-plain", baseConfig, "SELECT 1");
    expect(poolOpts.at(-1)?.ssl).toBeUndefined();
  });

  it("enables ssl with verification by default when tls is true", async () => {
    await queryPostgres("test:pg-tls", { ...baseConfig, tls: true }, "SELECT 1");
    expect(poolOpts.at(-1)?.ssl).toEqual({ rejectUnauthorized: true });
  });

  it("skips verification only when tlsRejectUnauthorized is explicitly false", async () => {
    await queryPostgres(
      "test:pg-tls-insecure",
      { ...baseConfig, tls: true, tlsRejectUnauthorized: false },
      "SELECT 1",
    );
    expect(poolOpts.at(-1)?.ssl).toEqual({ rejectUnauthorized: false });
  });

  it("preserves connectionTimeoutMillis: 5000", async () => {
    await queryPostgres("test:pg-timeout", baseConfig, "SELECT 1");
    expect(poolOpts.at(-1)?.connectionTimeoutMillis).toBe(5000);
  });
});

describe("postgres read-only transaction guard", () => {
  beforeEach(async () => {
    poolOpts.length = 0;
    poolQueries.length = 0;
    connectCalls.length = 0;
    clientEvents.length = 0;
    nextConnectError = null;
    nextClientScript = {};
    await closePostgresPools();
  });

  it("runs read-only queries on one dedicated client with BEGIN READ ONLY, extended queryMode, and ROLLBACK", async () => {
    const res = await queryPostgres("test:pg-ro", baseConfig, "SELECT 1 AS ok");
    expect(res).toEqual({ columns: ["ok"], rows: [{ ok: 1 }], rowCount: 1 });
    expect(poolQueries).toEqual([]);
    expect(connectCalls).toHaveLength(1);
    expect(clientEvents[0].queries).toEqual(["BEGIN READ ONLY", "SELECT 1 AS ok", "ROLLBACK"]);
    expect(clientEvents[0].queryArgs).toEqual([
      "BEGIN READ ONLY",
      { text: "SELECT 1 AS ok", queryMode: "extended" },
      "ROLLBACK",
    ]);
    expect(clientEvents[0].releasedWith).toEqual([undefined]);
    expect(clientEvents[0].removedErrorListeners).toBe(clientEvents[0].errorListenerCount);
  });

  it("does not fall back to pool.query or retry when pool.connect fails", async () => {
    nextConnectError = new Error("Connection terminated due to connection timeout");
    await expect(queryPostgres("test:pg-connect-fail", baseConfig, "SELECT 1")).rejects.toThrow(
      "connection timeout",
    );
    expect(connectCalls).toHaveLength(1);
    expect(poolQueries).toEqual([]);
    expect(clientEvents).toHaveLength(0);
  });

  it("discards client and does not run user SQL or fall back when BEGIN READ ONLY fails", async () => {
    nextClientScript = {
      onQuery: async (sql) => {
        if (sql === "BEGIN READ ONLY") throw new Error("begin failed");
        return { fields: [], rows: [], rowCount: 0 };
      },
    };
    await expect(queryPostgres("test:pg-begin-fail", baseConfig, "SELECT 1")).rejects.toThrow(
      "begin failed",
    );
    expect(poolQueries).toEqual([]);
    expect(clientEvents[0].queries).toEqual(["BEGIN READ ONLY"]);
    expect(clientEvents[0].releasedWith).toEqual([true]);
    expect(clientEvents[0].removedErrorListeners).toBe(clientEvents[0].errorListenerCount);
  });

  it("rolls back and cleanly releases client on recoverable PostgreSQL server error without retrying", async () => {
    nextClientScript = {
      onQuery: async (sql) => {
        if (sql === "INSERT INTO t VALUES (1)") {
          throw pgError("cannot execute INSERT in a read-only transaction", "25006", "ERROR");
        }
        return { fields: [], rows: [], rowCount: 0 };
      },
    };
    await expect(
      queryPostgres("test:pg-ro-err", baseConfig, "INSERT INTO t VALUES (1)"),
    ).rejects.toThrow("read-only transaction");
    expect(clientEvents[0].queries).toEqual([
      "BEGIN READ ONLY",
      "INSERT INTO t VALUES (1)",
      "ROLLBACK",
    ]);
    expect(clientEvents[0].releasedWith).toEqual([undefined]);
  });

  it("rolls back and cleanly releases client on PostgreSQL statement_timeout (57014)", async () => {
    nextClientScript = {
      onQuery: async (sql) => {
        if (sql === "SELECT pg_sleep(10)") {
          throw pgError("canceling statement due to statement timeout", "57014", "ERROR");
        }
        return { fields: [], rows: [], rowCount: 0 };
      },
    };
    await expect(
      queryPostgres("test:pg-stmt-timeout", baseConfig, "SELECT pg_sleep(10)"),
    ).rejects.toThrow("statement timeout");
    expect(clientEvents[0].queries).toEqual(["BEGIN READ ONLY", "SELECT pg_sleep(10)", "ROLLBACK"]);
    expect(clientEvents[0].releasedWith).toEqual([undefined]);
  });

  it("discards client and preserves original error when ROLLBACK fails after query error", async () => {
    nextClientScript = {
      onQuery: async (sql) => {
        if (sql === "SELECT 1/0") throw pgError("division by zero", "22012", "ERROR");
        if (sql === "ROLLBACK") throw new Error("rollback broken");
        return { fields: [], rows: [], rowCount: 0 };
      },
    };
    await expect(queryPostgres("test:pg-rb-fail-err", baseConfig, "SELECT 1/0")).rejects.toThrow(
      "division by zero",
    );
    expect(clientEvents[0].queries).toEqual(["BEGIN READ ONLY", "SELECT 1/0", "ROLLBACK"]);
    expect(clientEvents[0].releasedWith).toEqual([true]);
  });

  it("discards client and throws rollback error when ROLLBACK fails after successful query", async () => {
    nextClientScript = {
      onQuery: async (sql) => {
        if (sql === "ROLLBACK") throw new Error("rollback failed");
        return { fields: [{ name: "ok" }], rows: [{ ok: 1 }], rowCount: 1 };
      },
    };
    await expect(queryPostgres("test:pg-rb-fail-ok", baseConfig, "SELECT 1")).rejects.toThrow(
      "rollback failed",
    );
    expect(clientEvents[0].queries).toEqual(["BEGIN READ ONLY", "SELECT 1", "ROLLBACK"]);
    expect(clientEvents[0].releasedWith).toEqual([true]);
  });

  it("discards client without hanging on ROLLBACK when query throws non-server timeout/network error", async () => {
    nextClientScript = {
      onQuery: async (sql) => {
        if (sql === "SELECT pg_sleep(10)") throw new Error("Query read timeout");
        return { fields: [], rows: [], rowCount: 0 };
      },
    };
    await expect(
      queryPostgres("test:pg-net-timeout", baseConfig, "SELECT pg_sleep(10)"),
    ).rejects.toThrow("Query read timeout");
    expect(clientEvents[0].queries).toEqual(["BEGIN READ ONLY", "SELECT pg_sleep(10)"]);
    expect(clientEvents[0].releasedWith).toEqual([true]);
  });

  it("discards client without ROLLBACK on FATAL/admin shutdown server error (57P01)", async () => {
    nextClientScript = {
      onQuery: async (sql) => {
        if (sql === "SELECT 1") throw pgError("terminating connection", "57P01", "FATAL");
        return { fields: [], rows: [], rowCount: 0 };
      },
    };
    await expect(queryPostgres("test:pg-fatal", baseConfig, "SELECT 1")).rejects.toThrow(
      "terminating connection",
    );
    expect(clientEvents[0].queries).toEqual(["BEGIN READ ONLY", "SELECT 1"]);
    expect(clientEvents[0].releasedWith).toEqual([true]);
  });

  it("discards client and fails when error event fires while checked out", async () => {
    nextClientScript = {
      emitErrorDuringQuery: new Error("socket closed"),
    };
    await expect(
      queryPostgres("test:pg-client-err-evt", baseConfig, "SELECT 1"),
    ).rejects.toThrow("socket closed");
    expect(clientEvents[0].queries).toEqual(["BEGIN READ ONLY", "SELECT 1"]);
    expect(clientEvents[0].releasedWith).toEqual([true]);
    expect(clientEvents[0].removedErrorListeners).toBe(clientEvents[0].errorListenerCount);
  });

  it("keeps allowWrite behavior unchanged using pool.query directly", async () => {
    const res = await queryPostgres(
      "test:pg-rw",
      { ...baseConfig, allowWrite: true },
      "INSERT INTO t VALUES (1)",
    );
    expect(res).toEqual({ columns: ["ok"], rows: [{ ok: 1 }], rowCount: 1 });
    expect(connectCalls).toHaveLength(0);
    expect(poolQueries).toEqual(["INSERT INTO t VALUES (1)"]);
  });
});
