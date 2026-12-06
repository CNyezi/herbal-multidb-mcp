import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { loadConfig, interpolateEnv, validateSshConfig } from "../src/config.js";

describe("interpolateEnv", () => {
  it("replaces ${VAR} with env value", () => {
    process.env.TEST_HOST = "10.0.0.1";
    expect(interpolateEnv("${TEST_HOST}")).toBe("10.0.0.1");
    delete process.env.TEST_HOST;
  });

  it("uses default when env var missing", () => {
    delete process.env.MISSING_VAR;
    expect(interpolateEnv("${MISSING_VAR:-fallback}")).toBe("fallback");
  });

  it("returns original string when no pattern", () => {
    expect(interpolateEnv("plain-string")).toBe("plain-string");
  });
});

describe("loadConfig", () => {
  it("loads config with password directly in file", () => {
    const config = loadConfig("tests/fixtures/config.yaml");
    expect(config.projects.testproject).toBeDefined();
    expect(config.projects.testproject.connections["main-db"].password).toBe("secret123");
  });

  it("resolves inherit references", () => {
    const config = loadConfig("tests/fixtures/config.yaml");
    const logDb = config.projects.testproject.connections["log-db"];
    expect(logDb.host).toBe("localhost");
    expect(logDb.database).toBe("test_log");
  });
});

function loadYamlString(yamlContent: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "multidb-cfg-"));
  const filePath = path.join(tmpDir, "config.yaml");
  fs.writeFileSync(filePath, yamlContent, "utf8");
  try {
    return loadConfig(filePath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe("ssh config parsing and validation", () => {
  it("loads valid ssh config with all optional fields and env interpolation", () => {
    process.env.TEST_SSH_HOST = "af3-prod";
    try {
      const cfg = loadYamlString(`
projects:
  af3:
    connections:
      pg-prod:
        type: postgres
        host: 127.0.0.1
        port: 23001
        ssh:
          host: \${TEST_SSH_HOST}
          user: ubuntu
          port: 2222
          identityFile: ~/.ssh/af3_ed25519
          options:
            - "BindInterface=en0"
            - "ConnectTimeout=10"
      pg-child:
        type: postgres
        database: analytics
        inherit: pg-prod
`);
      const pgProd = cfg.projects.af3.connections["pg-prod"];
      expect(pgProd.ssh).toEqual({
        host: "af3-prod",
        user: "ubuntu",
        port: 2222,
        identityFile: "~/.ssh/af3_ed25519",
        options: ["BindInterface=en0", "ConnectTimeout=10"],
      });

      const pgChild = cfg.projects.af3.connections["pg-child"];
      expect(pgChild.ssh).toEqual(pgProd.ssh);
    } finally {
      delete process.env.TEST_SSH_HOST;
    }
  });

  it("loads minimal ssh config with only host", () => {
    const cfg = loadYamlString(`
projects:
  demo:
    connections:
      db:
        type: mysql
        host: 127.0.0.1
        port: 3306
        ssh:
          host: bastion
`);
    expect(cfg.projects.demo.connections.db.ssh).toEqual({ host: "bastion" });
  });

  it("rejects missing or empty ssh.host", () => {
    expect(() => validateSshConfig("db", {})).toThrow(/ssh\.host is required/);
    expect(() => validateSshConfig("db", { host: "" })).toThrow(/ssh\.host is required/);
    expect(() => validateSshConfig("db", { host: "   " })).toThrow(/ssh\.host is required/);
    expect(() => validateSshConfig("db", { host: "bad host" })).toThrow(/whitespace/);
    expect(() => validateSshConfig("db", { host: "-oProxyCommand=id" })).toThrow(/start with "-"/);
  });

  it("rejects invalid ssh.options entries", () => {
    const invalidOptions = [
      "NoEqualsSign",
      "=missingKey",
      "MissingValue=",
      "BindInterface=en0 extra",
      "ProxyCommand=nc host 22",
      "BindInterface=en0\nUser=root",
      "BindInterface=en0\r\n",
      "BindInterface=en0\tfoo",
      "-o BindInterface=en0",
      "123BadKey=val",
      "",
    ];

    for (const opt of invalidOptions) {
      expect(
        () => validateSshConfig("db", { host: "af3", options: [opt] }),
        `expected option ${JSON.stringify(opt)} to be rejected`
      ).toThrow(/Invalid ssh option/);
    }

    expect(() =>
      validateSshConfig("db", { host: "af3", options: "BindInterface=en0" })
    ).toThrow(/must be an array/);
  });

  it("rejects invalid ssh.port, ssh.user, and ssh.identityFile", () => {
    expect(() => validateSshConfig("db", { host: "af3", port: 0 })).toThrow(/ssh\.port/);
    expect(() => validateSshConfig("db", { host: "af3", port: 70000 })).toThrow(/ssh\.port/);
    expect(() => validateSshConfig("db", { host: "af3", port: 22.5 })).toThrow(/ssh\.port/);
    expect(() => validateSshConfig("db", { host: "af3", user: "bad user" })).toThrow(/ssh\.user/);
    expect(() => validateSshConfig("db", { host: "af3", identityFile: "/tmp/a\nb" })).toThrow(
      /ssh\.identityFile/
    );
  });

  it("rejects invalid ssh config when loaded from YAML", () => {
    expect(() =>
      loadYamlString(`
projects:
  demo:
    connections:
      db:
        type: postgres
        host: 127.0.0.1
        port: 5432
        ssh:
          user: ubuntu
`)
    ).toThrow(/ssh\.host is required/);

    expect(() =>
      loadYamlString(`
projects:
  demo:
    connections:
      db:
        type: postgres
        host: 127.0.0.1
        port: 5432
        ssh:
          host: af3
          options:
            - "BindInterface=en0 bad"
`)
    ).toThrow(/Invalid ssh option/);
  });
});
