import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_SSH_BIN = path.resolve(__dirname, "fixtures/fake-ssh.mjs");

const pgCalls: Array<{ opts: Record<string, unknown>; ended: boolean }> = [];
const mysqlCalls: Array<{ opts: Record<string, unknown>; ended: boolean }> = [];
const chCalls: Array<{ opts: Record<string, unknown>; closed: boolean }> = [];
const redisCalls: Array<{ opts: Record<string, unknown>; disconnected: boolean }> = [];
const mongoCalls: Array<{ uri: string; closed: boolean }> = [];

vi.mock("pg", () => ({
  default: {
    Pool: class MockPgPool {
      record: { opts: Record<string, unknown>; ended: boolean };
      constructor(opts: Record<string, unknown>) {
        this.record = { opts, ended: false };
        pgCalls.push(this.record);
      }
      async connect() {
        return {
          query: async () => ({ fields: [{ name: "ok" }], rows: [{ ok: 1 }], rowCount: 1 }),
          release: () => {},
        };
      }
      async query() {
        return { fields: [{ name: "ok" }], rows: [{ ok: 1 }], rowCount: 1 };
      }
      async end() {
        this.record.ended = true;
      }
    },
  },
}));

vi.mock("mysql2/promise", () => ({
  default: {
    createPool: (opts: Record<string, unknown>) => {
      const record = { opts, ended: false };
      mysqlCalls.push(record);
      return {
        getConnection: async () => ({
          query: async () => [[{ ok: 1 }], [{ name: "ok" }]],
          release: () => {},
          destroy: () => {},
        }),
        query: async () => [[{ ok: 1 }], [{ name: "ok" }]],
        end: async () => {
          record.ended = true;
        },
      };
    },
  },
}));

vi.mock("@clickhouse/client", () => ({
  createClient: (opts: Record<string, unknown>) => {
    const record = { opts, closed: false };
    chCalls.push(record);
    return {
      query: async () => ({ json: async () => [{ ok: 1 }] }),
      close: async () => {
        record.closed = true;
      },
    };
  },
}));

vi.mock("ioredis", () => ({
  Redis: class MockRedis {
    record: { opts: Record<string, unknown>; disconnected: boolean };
    constructor(opts: Record<string, unknown>) {
      this.record = { opts, disconnected: false };
      redisCalls.push(this.record);
    }
    async connect() {}
    disconnect() {
      this.record.disconnected = true;
    }
    async call() {
      return "PONG";
    }
  },
}));

vi.mock("mongodb", () => ({
  MongoClient: class MockMongoClient {
    record: { uri: string; closed: boolean };
    constructor(uri: string) {
      this.record = { uri, closed: false };
      mongoCalls.push(this.record);
    }
    async connect() {}
    db() {
      return {
        collection: () => ({
          find: () => ({
            limit: () => ({
              toArray: async () => [{ _id: 1 }],
            }),
          }),
        }),
      };
    }
    async close() {
      this.record.closed = true;
    }
  },
}));

const { execQuery, queryRedis, queryMongo, closeAll } = await import("../src/connection-pool.js");
const { getActiveTunnel } = await import("../src/ssh-tunnel.js");

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidDead(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

describe("connection-pool SSH tunnel integration across all drivers", () => {
  let echoServer: net.Server;
  let echoPort: number;
  const origSshBin = process.env.HERBAL_MULTIDB_SSH_BIN;

  beforeAll(async () => {
    echoServer = net.createServer((socket) => {
      socket.pipe(socket);
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => {
      echoServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = echoServer.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind echo server");
    echoPort = addr.port;
    process.env.HERBAL_MULTIDB_SSH_BIN = FAKE_SSH_BIN;
  });

  afterEach(async () => {
    await closeAll();
    delete process.env.FAKE_SSH_OVERRIDE_HOST;
    delete process.env.FAKE_SSH_OVERRIDE_PORT;
    pgCalls.length = 0;
    mysqlCalls.length = 0;
    chCalls.length = 0;
    redisCalls.length = 0;
    mongoCalls.length = 0;
  });

  afterAll(async () => {
    await closeAll();
    if (origSshBin === undefined) delete process.env.HERBAL_MULTIDB_SSH_BIN;
    else process.env.HERBAL_MULTIDB_SSH_BIN = origSshBin;
    await new Promise<void>((resolve) => echoServer.close(() => resolve()));
  });

  it("routes all 5 drivers through SSH tunnel local port", async () => {
    const ssh = { host: "af3", options: ["BindInterface=en0"] };

    await execQuery(
      "p:pg",
      { type: "postgres", host: "127.0.0.1", port: echoPort, ssh },
      "SELECT 1"
    );
    const pgTunnel = getActiveTunnel("p:pg")!;
    expect(pgCalls[0].opts.host).toBe("127.0.0.1");
    expect(pgCalls[0].opts.port).toBe(pgTunnel.localPort);

    await execQuery(
      "p:mysql",
      { type: "mysql", host: "127.0.0.1", port: echoPort, ssh },
      "SELECT 1"
    );
    const mysqlTunnel = getActiveTunnel("p:mysql")!;
    expect(mysqlCalls[0].opts.host).toBe("127.0.0.1");
    expect(mysqlCalls[0].opts.port).toBe(mysqlTunnel.localPort);

    await execQuery(
      "p:ch",
      { type: "clickhouse", host: "127.0.0.1", port: echoPort, ssh },
      "SELECT 1"
    );
    const chTunnel = getActiveTunnel("p:ch")!;
    expect(chCalls[0].opts.url).toBe(`http://127.0.0.1:${chTunnel.localPort}`);

    await queryRedis(
      "p:redis",
      { type: "redis", host: "127.0.0.1", port: echoPort, ssh },
      "PING",
      []
    );
    const redisTunnel = getActiveTunnel("p:redis")!;
    expect(redisCalls[0].opts.host).toBe("127.0.0.1");
    expect(redisCalls[0].opts.port).toBe(redisTunnel.localPort);

    await queryMongo(
      "p:mongo",
      { type: "mongo", host: "127.0.0.1", port: echoPort, database: "app", ssh },
      "users"
    );
    const mongoTunnel = getActiveTunnel("p:mongo")!;
    expect(mongoCalls[0].uri).toBe(`mongodb://127.0.0.1:${mongoTunnel.localPort}`);

    const pids = [
      pgTunnel.pid!,
      mysqlTunnel.pid!,
      chTunnel.pid!,
      redisTunnel.pid!,
      mongoTunnel.pid!,
    ];
    await closeAll();
    for (const pid of pids) {
      expect(await waitForPidDead(pid)).toBe(true);
    }
  });

  it("preserves original hostname as TLS servername when tunneling DNS hosts, and omits it for IP literals", async () => {
    process.env.FAKE_SSH_OVERRIDE_HOST = "127.0.0.1";
    process.env.FAKE_SSH_OVERRIDE_PORT = String(echoPort);
    const ssh = { host: "af3" };

    await execQuery(
      "p:pg-tls-dns",
      { type: "postgres", host: "db.internal.example.com", port: 5432, tls: true, ssh },
      "SELECT 1"
    );
    expect(pgCalls[0].opts.host).toBe("127.0.0.1");
    expect(pgCalls[0].opts.ssl).toEqual({
      rejectUnauthorized: true,
      servername: "db.internal.example.com",
    });

    await execQuery(
      "p:pg-tls-ip",
      { type: "postgres", host: "127.0.0.1", port: echoPort, tls: true, ssh },
      "SELECT 1"
    );
    expect(pgCalls[1].opts.ssl).toEqual({ rejectUnauthorized: true });

    await execQuery(
      "p:mysql-tls-dns",
      { type: "mysql", host: "mysql.internal.example.com", port: 3306, tls: true, ssh },
      "SELECT 1"
    );
    expect(mysqlCalls[0].opts.ssl).toEqual({
      rejectUnauthorized: true,
      servername: "mysql.internal.example.com",
    });

    await queryRedis(
      "p:redis-tls-dns",
      { type: "redis", host: "redis.internal.example.com", port: 6379, tls: true, ssh },
      "PING",
      []
    );
    expect(redisCalls[0].opts.tls).toEqual({
      rejectUnauthorized: true,
      servername: "redis.internal.example.com",
    });

    await execQuery(
      "p:ch-tls-dns",
      { type: "clickhouse", host: "ch.internal.example.com", port: 8443, tls: true, ssh },
      "SELECT 1"
    );
    const chAgent = chCalls[0].opts.http_agent as { options?: Record<string, unknown> } | undefined;
    expect(chAgent).toBeDefined();
    expect(chAgent?.options?.servername).toBe("ch.internal.example.com");
    expect(chAgent?.options?.rejectUnauthorized).toBe(true);
  });

  it("closes old driver pool and rebuilds tunnel + pool after unexpected ssh exit", async () => {
    const connCfg: ConnectionConfig = {
      type: "postgres",
      host: "127.0.0.1",
      port: echoPort,
      password: "super-secret-db-password",
      ssh: { host: "af3" },
    };

    await execQuery("p:pg-recover", connCfg, "SELECT 1");
    const firstTunnel = getActiveTunnel("p:pg-recover")!;
    expect(pgCalls).toHaveLength(1);
    expect(pgCalls[0].opts.port).toBe(firstTunnel.localPort);
    expect(pgCalls[0].ended).toBe(false);

    // Kill ssh process unexpectedly
    process.kill(firstTunnel.pid!, "SIGKILL");
    expect(await waitForPidDead(firstTunnel.pid!)).toBe(true);
    await new Promise((r) => setTimeout(r, 50));

    // Old pool should have been torn down
    expect(pgCalls[0].ended).toBe(true);

    // Next query rebuilds tunnel and creates a new pool pointing to the new local port
    await execQuery("p:pg-recover", connCfg, "SELECT 1");
    const secondTunnel = getActiveTunnel("p:pg-recover")!;
    expect(secondTunnel.id).not.toBe(firstTunnel.id);
    expect(secondTunnel.pid).not.toBe(firstTunnel.pid);
    expect(pgCalls).toHaveLength(2);
    expect(pgCalls[1].opts.port).toBe(secondTunnel.localPort);
  });

  it("never leaks database password in ssh failure error messages", async () => {
    const connCfg: ConnectionConfig = {
      type: "postgres",
      host: "127.0.0.1",
      port: echoPort,
      password: "DO_NOT_LEAK_THIS_PASSWORD",
      ssh: { host: "fail-host" },
    };

    let caught: Error | undefined;
    try {
      await execQuery("p:pg-fail", connCfg, "SELECT 1");
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeDefined();
    expect(caught!.message).toContain("Permission denied");
    expect(caught!.message).not.toContain("DO_NOT_LEAK_THIS_PASSWORD");
  });
});
