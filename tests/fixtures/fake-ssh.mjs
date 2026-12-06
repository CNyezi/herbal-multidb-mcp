#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";

const args = process.argv.slice(2);

if (process.env.FAKE_SSH_ARGS_FILE) {
  fs.appendFileSync(process.env.FAKE_SSH_ARGS_FILE, JSON.stringify(args) + "\n", "utf8");
}

const host = args[args.length - 1] ?? "";

if (host === "fail-host") {
  process.stderr.write("debug1: connecting to fail-host\n");
  process.stderr.write("Permission denied (publickey).\n");
  process.stderr.write("Connection closed by 203.0.113.1 port 22\n");
  process.exit(255);
}

if (host === "hang-host") {
  process.stderr.write("Connecting to hang-host...\n");
  const timer = setInterval(() => {}, 60_000);
  const shutdown = () => {
    clearInterval(timer);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else {
  const lIndex = args.indexOf("-L");
  if (lIndex === -1 || !args[lIndex + 1]) {
    process.stderr.write("fake-ssh: missing -L argument\n");
    process.exit(2);
  }

  const forwardSpec = args[lIndex + 1];
  // Match 127.0.0.1:<localPort>:[ipv6]:<remotePort> or 127.0.0.1:<localPort>:<remoteHost>:<remotePort>
  const match = forwardSpec.match(/^([^:]+):(\d+):(?:\[([^\]]+)\]|([^:]+)):(\d+)$/);
  if (!match) {
    process.stderr.write(`fake-ssh: invalid -L spec: ${forwardSpec}\n`);
    process.exit(2);
  }

  const bindHost = match[1];
  const localPort = Number(match[2]);
  const remoteHost = match[3] ?? match[4];
  const remotePort = Number(match[5]);

  // Allow tests to redirect a hostname (like db.internal.example.com) to a real local echo port via env
  const actualRemoteHost = process.env.FAKE_SSH_OVERRIDE_HOST || remoteHost;
  const actualRemotePort = process.env.FAKE_SSH_OVERRIDE_PORT
    ? Number(process.env.FAKE_SSH_OVERRIDE_PORT)
    : remotePort;

  const server = net.createServer((clientSocket) => {
    const upstream = net.createConnection({ host: actualRemoteHost, port: actualRemotePort });
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);

    const cleanup = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    clientSocket.on("error", cleanup);
    upstream.on("error", cleanup);
    clientSocket.on("close", cleanup);
    upstream.on("close", cleanup);
  });

  server.on("error", (err) => {
    process.stderr.write(`fake-ssh: listen error: ${err.message}\n`);
    process.exit(1);
  });

  server.listen(localPort, bindHost);

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 200).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
