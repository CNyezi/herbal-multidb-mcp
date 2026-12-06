import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { validateSshConfig } from "./config.js";
import type { SshConfig } from "./types.js";

const DEFAULT_READY_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 50;
const PROBE_CONNECT_TIMEOUT_MS = 500;
const KILL_GRACE_MS = 2_000;
const MAX_STDERR_BYTES = 8 * 1024;
const STDERR_TAIL_LINES = 8;

export interface ActiveTunnel {
  id: number;
  localHost: "127.0.0.1";
  localPort: number;
  pid: number | undefined;
}

export interface EnsureTunnelOptions {
  readyTimeoutMs?: number;
}

interface TunnelEntry {
  id: number;
  key: string;
  localPort: number;
  child: ChildProcess;
  exited: boolean;
  closing: boolean;
  closedPromise: Promise<void>;
}

let nextTunnelId = 1;
const tunnels = new Map<string, TunnelEntry>();
const pendingTunnels = new Map<string, Promise<ActiveTunnel>>();
const activeChildren = new Set<ChildProcess>();
const exitListeners = new Set<(key: string) => void>();

export function getSshBinary(): string {
  return process.env.HERBAL_MULTIDB_SSH_BIN || "ssh";
}

export function expandTilde(filePath: string): string {
  const home = process.env.HOME || os.homedir();
  if (filePath === "~") return home;
  if (filePath.startsWith("~/")) return path.join(home, filePath.slice(2));
  return filePath;
}

export function buildSshArgs(
  ssh: SshConfig,
  localPort: number,
  remoteHost: string,
  remotePort: number
): string[] {
  const validated = validateSshConfig("ssh", ssh);
  const formattedRemoteHost =
    remoteHost.includes(":") && !remoteHost.startsWith("[")
      ? `[${remoteHost}]`
      : remoteHost;

  const args: string[] = [
    "-N",
    "-L",
    `127.0.0.1:${localPort}:${formattedRemoteHost}:${remotePort}`,
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "BatchMode=yes",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3",
  ];

  if (validated.port !== undefined) {
    args.push("-p", String(validated.port));
  }
  if (validated.user) {
    args.push("-l", validated.user);
  }
  if (validated.identityFile) {
    args.push("-i", expandTilde(validated.identityFile));
  }
  if (validated.options) {
    for (const opt of validated.options) {
      args.push("-o", opt);
    }
  }

  args.push(validated.host);
  return args;
}

function getFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to allocate a free local port")));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function formatStderrTail(buffer: string): string {
  const lines = buffer
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";
  return lines.slice(-STDERR_TAIL_LINES).join("\n");
}

function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };

    child.once("exit", done);
    child.once("error", done);

    try {
      child.kill("SIGTERM");
    } catch {
      done();
      return;
    }

    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // already exited
        }
      }
      done();
    }, KILL_GRACE_MS);
    killTimer.unref();
  });
}

function waitForTunnelReady(
  child: ChildProcess,
  sshHost: string,
  sshBin: string,
  localPort: number,
  getStderr: () => string,
  stderrEnded: Promise<void>,
  timeoutMs: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let currentSocket: net.Socket | undefined;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (pollTimer) clearTimeout(pollTimer);
      if (currentSocket && !currentSocket.destroyed) {
        currentSocket.destroy();
      }
      child.off("error", onError);
      child.off("exit", onExit);
    };

    const finishResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onError = (err: Error) => {
      finishReject(new Error(`SSH tunnel (${sshHost}) failed to start "${sshBin}": ${err.message}`));
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      // Give stderr a brief moment to flush remaining lines before constructing the error
      const waitStderr = Promise.race([
        stderrEnded,
        new Promise<void>((r) => {
          const t = setTimeout(r, 200);
          t.unref();
        }),
      ]);
      void waitStderr.then(() => {
        const reason =
          code !== null ? `exited with code ${code}` : `terminated by signal ${signal ?? "unknown"}`;
        const tail = formatStderrTail(getStderr());
        const suffix = tail ? `:\n${tail}` : "";
        reject(new Error(`SSH tunnel (${sshHost}) ${reason}${suffix}`));
      });
    };

    child.once("error", onError);
    child.once("exit", onExit);

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateChild(child).finally(() => {
        const tail = formatStderrTail(getStderr());
        const suffix = tail ? `:\n${tail}` : "";
        reject(
          new Error(
            `SSH tunnel (${sshHost}) timed out after ${timeoutMs}ms waiting for 127.0.0.1:${localPort}${suffix}`
          )
        );
      });
    }, timeoutMs);
    timeoutTimer.unref();

    const probe = () => {
      if (settled) return;
      const socket = net.createConnection({ host: "127.0.0.1", port: localPort });
      currentSocket = socket;
      socket.setTimeout(PROBE_CONNECT_TIMEOUT_MS);

      let probeDone = false;
      const retry = () => {
        if (probeDone) return;
        probeDone = true;
        socket.destroy();
        if (!settled) {
          pollTimer = setTimeout(probe, POLL_INTERVAL_MS);
          pollTimer.unref();
        }
      };

      socket.once("connect", () => {
        if (probeDone) return;
        probeDone = true;
        socket.destroy();
        finishResolve();
      });
      socket.once("timeout", retry);
      socket.once("error", retry);
    };

    probe();
  });
}

async function startTunnel(
  key: string,
  ssh: SshConfig,
  remoteHost: string,
  remotePort: number,
  options?: EnsureTunnelOptions
): Promise<ActiveTunnel> {
  const localPort = await getFreeLocalPort();
  const sshBin = getSshBinary();
  const args = buildSshArgs(ssh, localPort, remoteHost, remotePort);

  // Never use a shell; pass explicit argv array and isolate stdin/stdout from MCP stdio transport.
  const child = spawn(sshBin, args, {
    stdio: ["ignore", "ignore", "pipe"],
  });
  activeChildren.add(child);

  let stderrBuf = "";
  const stderrEnded = new Promise<void>((resolve) => {
    if (!child.stderr) {
      resolve();
      return;
    }
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrBuf += chunk;
      if (stderrBuf.length > MAX_STDERR_BYTES) {
        stderrBuf = stderrBuf.slice(-MAX_STDERR_BYTES);
      }
    });
    child.stderr.once("end", resolve);
    child.stderr.once("close", resolve);
  });

  const closedPromise = new Promise<void>((resolve) => {
    const done = () => {
      activeChildren.delete(child);
      resolve();
    };
    child.once("exit", done);
    child.once("error", done);
  });

  const timeoutMs = options?.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  await waitForTunnelReady(
    child,
    ssh.host,
    sshBin,
    localPort,
    () => stderrBuf,
    stderrEnded,
    timeoutMs
  );

  // Guard against exit racing right after readiness probe succeeded
  if (child.exitCode !== null || child.signalCode !== null) {
    const tail = formatStderrTail(stderrBuf);
    throw new Error(
      `SSH tunnel (${ssh.host}) exited immediately after becoming ready${tail ? `:\n${tail}` : ""}`
    );
  }

  const entry: TunnelEntry = {
    id: nextTunnelId++,
    key,
    localPort,
    child,
    exited: false,
    closing: false,
    closedPromise,
  };
  tunnels.set(key, entry);

  child.once("exit", () => {
    entry.exited = true;
    if (tunnels.get(key) === entry) {
      tunnels.delete(key);
    }
    if (!entry.closing) {
      for (const listener of exitListeners) {
        try {
          listener(key);
        } catch {
          // listener errors should not crash process
        }
      }
    }
  });

  return {
    id: entry.id,
    localHost: "127.0.0.1",
    localPort: entry.localPort,
    pid: child.pid,
  };
}

export async function ensureTunnel(
  key: string,
  ssh: SshConfig,
  remoteHost: string,
  remotePort: number,
  options?: EnsureTunnelOptions
): Promise<ActiveTunnel> {
  const existing = tunnels.get(key);
  if (
    existing &&
    !existing.exited &&
    !existing.closing &&
    existing.child.exitCode === null &&
    existing.child.signalCode === null
  ) {
    return {
      id: existing.id,
      localHost: "127.0.0.1",
      localPort: existing.localPort,
      pid: existing.child.pid,
    };
  }

  const pending = pendingTunnels.get(key);
  if (pending) {
    return pending;
  }

  const promise = startTunnel(key, ssh, remoteHost, remotePort, options).finally(() => {
    if (pendingTunnels.get(key) === promise) {
      pendingTunnels.delete(key);
    }
  });
  pendingTunnels.set(key, promise);
  return promise;
}

export function onTunnelExit(listener: (key: string) => void): () => void {
  exitListeners.add(listener);
  return () => {
    exitListeners.delete(listener);
  };
}

export function getActiveTunnel(key: string): ActiveTunnel | undefined {
  const entry = tunnels.get(key);
  if (!entry || entry.exited || entry.closing) return undefined;
  return {
    id: entry.id,
    localHost: "127.0.0.1",
    localPort: entry.localPort,
    pid: entry.child.pid,
  };
}

export async function closeTunnel(key: string): Promise<void> {
  const entry = tunnels.get(key);
  if (!entry) return;
  entry.closing = true;
  tunnels.delete(key);
  await terminateChild(entry.child);
}

export async function closeAllTunnels(): Promise<void> {
  for (const entry of tunnels.values()) {
    entry.closing = true;
  }
  tunnels.clear();
  const children = Array.from(activeChildren);
  await Promise.all(children.map((child) => terminateChild(child)));
}

export function killAllTunnelsSync(): void {
  for (const entry of tunnels.values()) {
    entry.closing = true;
  }
  tunnels.clear();
  for (const child of activeChildren) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore if already dead
      }
    }
  }
}

process.on("exit", killAllTunnelsSync);
