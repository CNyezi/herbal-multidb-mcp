import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  buildSshArgs,
  closeAllTunnels,
  ensureTunnel,
  expandTilde,
  getActiveTunnel,
  killAllTunnelsSync,
  onTunnelExit,
} from "../src/ssh-tunnel.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_SSH_BIN = path.resolve(__dirname, "fixtures/fake-ssh.mjs");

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

function sendAndReceiveTcp(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(payload);
    });
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      data += chunk;
      if (data.length >= payload.length) {
        socket.end();
        resolve(data);
      }
    });
    socket.on("error", reject);
    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error("TCP echo timed out"));
    });
  });
}

describe("buildSshArgs & expandTilde", () => {
  it("builds minimal ssh args with required safety defaults", () => {
    const args = buildSshArgs({ host: "af3" }, 45123, "127.0.0.1", 23001);
    expect(args).toEqual([
      "-N",
      "-L",
      "127.0.0.1:45123:127.0.0.1:23001",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "ServerAliveInterval=30",
      "-o",
      "ServerAliveCountMax=3",
      "af3",
    ]);
  });

  it("includes user, port, tilde-expanded identityFile, and custom -o options", () => {
    const origHome = process.env.HOME;
    process.env.HOME = "/Users/tester";
    try {
      const args = buildSshArgs(
        {
          host: "af3",
          user: "ubuntu",
          port: 2222,
          identityFile: "~/.ssh/id_af3",
          options: ["BindInterface=en0", "ConnectTimeout=10"],
        },
        50000,
        "127.0.0.1",
        23001
      );
      expect(args).toEqual([
        "-N",
        "-L",
        "127.0.0.1:50000:127.0.0.1:23001",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "BatchMode=yes",
        "-o",
        "ServerAliveInterval=30",
        "-o",
        "ServerAliveCountMax=3",
        "-p",
        "2222",
        "-l",
        "ubuntu",
        "-i",
        path.join("/Users/tester", ".ssh/id_af3"),
        "-o",
        "BindInterface=en0",
        "-o",
        "ConnectTimeout=10",
        "af3",
      ]);
      expect(expandTilde("~")).toBe("/Users/tester");
      expect(expandTilde("/abs/path/key")).toBe("/abs/path/key");
    } finally {
      process.env.HOME = origHome;
    }
  });

  it("wraps IPv6 remote hosts in brackets in -L spec", () => {
    const args = buildSshArgs({ host: "af3" }, 51000, "::1", 5432);
    expect(args[2]).toBe("127.0.0.1:51000:[::1]:5432");
  });

  it("rejects invalid ssh options when building args directly", () => {
    expect(() =>
      buildSshArgs({ host: "af3", options: ["Bad Option=1"] }, 51000, "127.0.0.1", 5432)
    ).toThrow(/Invalid ssh option/);
  });
});

describe("SSH tunnel integration (with fake ssh binary)", () => {
  let echoServer: net.Server;
  let echoPort: number;
  const origSshBin = process.env.HERBAL_MULTIDB_SSH_BIN;
  let argsFile: string;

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
    await closeAllTunnels();
    delete process.env.FAKE_SSH_ARGS_FILE;
    if (argsFile && fs.existsSync(argsFile)) {
      fs.rmSync(argsFile, { force: true });
    }
  });

  afterAll(async () => {
    await closeAllTunnels();
    if (origSshBin === undefined) delete process.env.HERBAL_MULTIDB_SSH_BIN;
    else process.env.HERBAL_MULTIDB_SSH_BIN = origSshBin;
    await new Promise<void>((resolve) => echoServer.close(() => resolve()));
  });

  it("establishes tunnel, passes expected ssh args, and forwards TCP traffic", async () => {
    argsFile = path.join(os.tmpdir(), `fake-ssh-args-${Date.now()}.jsonl`);
    process.env.FAKE_SSH_ARGS_FILE = argsFile;

    const tunnel = await ensureTunnel(
      "proj:echo-conn",
      {
        host: "af3",
        user: "ubuntu",
        port: 2222,
        identityFile: "~/.ssh/test_key",
        options: ["BindInterface=en0"],
      },
      "127.0.0.1",
      echoPort
    );

    expect(tunnel.localHost).toBe("127.0.0.1");
    expect(tunnel.localPort).toBeGreaterThan(0);
    expect(tunnel.pid).toBeDefined();
    expect(isPidAlive(tunnel.pid!)).toBe(true);

    const echoed = await sendAndReceiveTcp(tunnel.localPort, "ping-through-ssh");
    expect(echoed).toBe("ping-through-ssh");

    const lines = fs.readFileSync(argsFile, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const spawnedArgs = JSON.parse(lines[0]) as string[];
    expect(spawnedArgs).toContain("-N");
    expect(spawnedArgs).toContain(`127.0.0.1:${tunnel.localPort}:127.0.0.1:${echoPort}`);
    expect(spawnedArgs).toContain("ExitOnForwardFailure=yes");
    expect(spawnedArgs).toContain("BatchMode=yes");
    expect(spawnedArgs).toContain("BindInterface=en0");
    expect(spawnedArgs).toContain("ubuntu");
    expect(spawnedArgs).toContain("2222");
    expect(spawnedArgs.at(-1)).toBe("af3");
  });

  it("caches and reuses tunnel across sequential and concurrent callers", async () => {
    argsFile = path.join(os.tmpdir(), `fake-ssh-reuse-${Date.now()}.jsonl`);
    process.env.FAKE_SSH_ARGS_FILE = argsFile;

    const [t1, t2] = await Promise.all([
      ensureTunnel("proj:cached", { host: "af3" }, "127.0.0.1", echoPort),
      ensureTunnel("proj:cached", { host: "af3" }, "127.0.0.1", echoPort),
    ]);
    const t3 = await ensureTunnel("proj:cached", { host: "af3" }, "127.0.0.1", echoPort);

    expect(t1.id).toBe(t2.id);
    expect(t1.id).toBe(t3.id);
    expect(t1.localPort).toBe(t3.localPort);
    expect(t1.pid).toBe(t3.pid);

    const lines = fs.readFileSync(argsFile, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
  });

  it("fails immediately with stderr tail when ssh exits during startup", async () => {
    const start = Date.now();
    await expect(
      ensureTunnel("proj:fail", { host: "fail-host" }, "127.0.0.1", echoPort)
    ).rejects.toThrow(/exited with code 255[\s\S]*Permission denied \(publickey\)/);

    // Should fail immediately rather than waiting for 15s timeout
    expect(Date.now() - start).toBeLessThan(3000);
    expect(getActiveTunnel("proj:fail")).toBeUndefined();
  });

  it("times out and kills hanging ssh process when local port never opens", async () => {
    await expect(
      ensureTunnel("proj:hang", { host: "hang-host" }, "127.0.0.1", echoPort, {
        readyTimeoutMs: 300,
      })
    ).rejects.toThrow(/timed out after 300ms[\s\S]*Connecting to hang-host/);
    expect(getActiveTunnel("proj:hang")).toBeUndefined();
  });

  it("auto-rebuilds tunnel after ssh process exits unexpectedly", async () => {
    const exitedKeys: string[] = [];
    const unsubscribe = onTunnelExit((k) => exitedKeys.push(k));
    try {
      const first = await ensureTunnel("proj:rebuild", { host: "af3" }, "127.0.0.1", echoPort);
      expect(await sendAndReceiveTcp(first.localPort, "before-crash")).toBe("before-crash");

      // Simulate unexpected ssh crash
      process.kill(first.pid!, "SIGKILL");
      expect(await waitForPidDead(first.pid!)).toBe(true);
      // Allow exit event loop turn to settle
      await new Promise((r) => setTimeout(r, 50));

      expect(exitedKeys).toContain("proj:rebuild");
      expect(getActiveTunnel("proj:rebuild")).toBeUndefined();

      // Next call rebuilds a fresh tunnel
      const second = await ensureTunnel("proj:rebuild", { host: "af3" }, "127.0.0.1", echoPort);
      expect(second.id).not.toBe(first.id);
      expect(second.pid).not.toBe(first.pid);
      expect(await sendAndReceiveTcp(second.localPort, "after-crash")).toBe("after-crash");
    } finally {
      unsubscribe();
    }
  });

  it("kills ssh child processes on closeAllTunnels and killAllTunnelsSync", async () => {
    const t1 = await ensureTunnel("proj:cleanup-1", { host: "af3" }, "127.0.0.1", echoPort);
    expect(isPidAlive(t1.pid!)).toBe(true);

    await closeAllTunnels();
    expect(await waitForPidDead(t1.pid!)).toBe(true);

    const t2 = await ensureTunnel("proj:cleanup-2", { host: "af3" }, "127.0.0.1", echoPort);
    expect(isPidAlive(t2.pid!)).toBe(true);

    killAllTunnelsSync();
    expect(await waitForPidDead(t2.pid!)).toBe(true);
    expect(process.listeners("exit")).toContain(killAllTunnelsSync);
  });
});
