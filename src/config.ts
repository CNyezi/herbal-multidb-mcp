import { readFileSync, existsSync } from "fs";
import { parse as parseYaml } from "yaml";
import type { DbMcpConfig, ConnectionConfig, SshConfig } from "./types.js";

const ENV_PATTERN = /\$\{([^}]+)\}/g;
const SSH_OPTION_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*=[^\s\0]+$/;

export function validateSshConfig(connName: string, raw: unknown): SshConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid ssh config for "${connName}": expected an object`);
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj.host !== "string" || obj.host.trim().length === 0) {
    throw new Error(`Invalid ssh config for "${connName}": ssh.host is required`);
  }
  if (/[\s\0]/.test(obj.host) || obj.host.startsWith("-")) {
    throw new Error(
      `Invalid ssh config for "${connName}": ssh.host must not contain whitespace or start with "-"`
    );
  }

  const result: SshConfig = { host: obj.host };

  if (obj.user !== undefined) {
    if (
      typeof obj.user !== "string" ||
      obj.user.trim().length === 0 ||
      /[\s\0]/.test(obj.user) ||
      obj.user.startsWith("-")
    ) {
      throw new Error(
        `Invalid ssh config for "${connName}": ssh.user must be a non-empty string without whitespace`
      );
    }
    result.user = obj.user;
  }

  if (obj.port !== undefined) {
    const parsedPort =
      typeof obj.port === "number"
        ? obj.port
        : typeof obj.port === "string" && /^\d+$/.test(obj.port)
          ? Number(obj.port)
          : NaN;
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new Error(
        `Invalid ssh config for "${connName}": ssh.port must be an integer between 1 and 65535`
      );
    }
    result.port = parsedPort;
  }

  if (obj.identityFile !== undefined) {
    if (
      typeof obj.identityFile !== "string" ||
      obj.identityFile.trim().length === 0 ||
      /[\r\n\0]/.test(obj.identityFile)
    ) {
      throw new Error(
        `Invalid ssh config for "${connName}": ssh.identityFile must be a non-empty path without newlines`
      );
    }
    result.identityFile = obj.identityFile;
  }

  if (obj.options !== undefined) {
    if (!Array.isArray(obj.options)) {
      throw new Error(
        `Invalid ssh config for "${connName}": ssh.options must be an array of "Key=Value" strings`
      );
    }
    const validatedOptions: string[] = [];
    for (const opt of obj.options) {
      if (typeof opt !== "string" || !SSH_OPTION_PATTERN.test(opt)) {
        throw new Error(
          `Invalid ssh option for "${connName}": each option must be "Key=Value" without whitespace or newlines`
        );
      }
      validatedOptions.push(opt);
    }
    result.options = validatedOptions;
  }

  return result;
}

export function interpolateEnv(value: string): string {
  return value.replace(ENV_PATTERN, (_, expr: string) => {
    const [varName, defaultVal] = expr.split(":-");
    return process.env[varName] ?? defaultVal ?? "";
  });
}

function deepInterpolate(obj: unknown): unknown {
  if (typeof obj === "string") return interpolateEnv(obj);
  if (Array.isArray(obj)) return obj.map(deepInterpolate);
  if (obj !== null && typeof obj === "object") {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      result[k] = deepInterpolate(v);
    }
    return result;
  }
  return obj;
}

function resolveInherit(
  connections: Record<string, ConnectionConfig>
): Record<string, ConnectionConfig> {
  const resolved: Record<string, ConnectionConfig> = {};
  for (const [name, conn] of Object.entries(connections)) {
    if (conn.inherit) {
      const parent = connections[conn.inherit];
      if (!parent)
        throw new Error(
          `inherit target "${conn.inherit}" not found for "${name}"`
        );
      const { inherit: _, ...ownFields } = conn;
      resolved[name] = { ...parent, ...stripUndefined(ownFields) };
    } else {
      resolved[name] = { ...conn };
    }
  }
  return resolved;
}

function stripUndefined(
  obj: Record<string, unknown>
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined)
  ) as Record<string, unknown>;
}

export function loadConfig(configPath?: string): DbMcpConfig {
  const cfgPath =
    configPath ?? `${process.env.HOME}/.config/db-mcp/config.yaml`;
  if (!existsSync(cfgPath)) {
    throw new Error(`Config not found: ${cfgPath}`);
  }
  const raw = parseYaml(readFileSync(cfgPath, "utf-8")) as Record<
    string,
    unknown
  >;

  const interpolated = deepInterpolate(raw) as DbMcpConfig;

  for (const project of Object.values(interpolated.projects)) {
    project.connections = resolveInherit(project.connections);
    for (const [connName, conn] of Object.entries(project.connections)) {
      if (conn.ssh !== undefined) {
        conn.ssh = validateSshConfig(connName, conn.ssh);
      }
    }
  }

  return interpolated;
}
