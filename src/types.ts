export type DbType = "mysql" | "postgres" | "redis" | "mongo" | "clickhouse";

export interface SshConfig {
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
  options?: string[];
}

export interface ConnectionConfig {
  type: DbType;
  host: string;
  port: number;
  database?: string;
  user?: string;
  password?: string;
  inherit?: string; // inherit from another connection in same project
  description?: string;
  readonly?: boolean;
  allowWrite?: boolean; // default false — set true to allow INSERT/UPDATE/DELETE etc.
  tls?: boolean; // enable TLS/in-transit encryption — honored by mysql, postgres, redis, clickhouse
  tlsRejectUnauthorized?: boolean; // default true (verified); set false to skip cert verification (e.g. managed DBs without a usable CA chain)
  ssh?: SshConfig; // optional SSH local port-forwarding tunnel via system `ssh`
  /** Internal: original remote hostname preserved for TLS SNI / cert verification when connecting through an SSH tunnel. */
  tlsServername?: string;
}

export interface ProjectConfig {
  description?: string;
  workspaces?: string[]; // optional, reserved for future use
  connections: Record<string, ConnectionConfig>;
}

export interface DbMcpConfig {
  projects: Record<string, ProjectConfig>;
}

export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
}
