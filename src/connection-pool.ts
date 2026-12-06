import net from "node:net";
import type { ConnectionConfig, DbType, QueryResult } from "./types.js";
import {
  queryMysql,
  listTablesMysql,
  describeTableMysql,
  closeMysqlPool,
  closeMysqlPools,
} from "./drivers/mysql.js";
import {
  queryPostgres,
  listTablesPostgres,
  describeTablePostgres,
  closePostgresPool,
  closePostgresPools,
} from "./drivers/postgres.js";
import {
  queryRedis as driverQueryRedis,
  closeRedisClient,
  closeRedisClients,
} from "./drivers/redis.js";
import {
  queryMongo as driverQueryMongo,
  writeMongo as driverWriteMongo,
  listCollectionsMongo,
  closeMongoClient,
  closeMongoClients,
} from "./drivers/mongo.js";
import type { MongoWriteOp } from "./drivers/mongo.js";
import {
  queryClickHouse,
  listTablesClickHouse,
  describeTableClickHouse,
  closeClickHousePool,
  closeClickHousePools,
} from "./drivers/clickhouse.js";
import { ensureTunnel, onTunnelExit, closeAllTunnels } from "./ssh-tunnel.js";

const poolMeta = new Map<string, { type: DbType; tunnelId: number }>();
const closingPools = new Map<string, Promise<void>>();

async function closeDriverPool(poolKey: string, type: DbType): Promise<void> {
  switch (type) {
    case "mysql":
      return closeMysqlPool(poolKey);
    case "postgres":
      return closePostgresPool(poolKey);
    case "redis":
      return closeRedisClient(poolKey);
    case "mongo":
      return closeMongoClient(poolKey);
    case "clickhouse":
      return closeClickHousePool(poolKey);
  }
}

onTunnelExit((poolKey) => {
  const meta = poolMeta.get(poolKey);
  if (!meta) return;
  poolMeta.delete(poolKey);
  const closePromise = closeDriverPool(poolKey, meta.type).finally(() => {
    if (closingPools.get(poolKey) === closePromise) {
      closingPools.delete(poolKey);
    }
  });
  closingPools.set(poolKey, closePromise);
});

async function resolveConnectionConfig(
  poolKey: string,
  config: ConnectionConfig
): Promise<ConnectionConfig> {
  if (!config.ssh) return config;

  const pendingClose = closingPools.get(poolKey);
  if (pendingClose) {
    await pendingClose;
  }

  const tunnel = await ensureTunnel(poolKey, config.ssh, config.host, config.port);
  const prev = poolMeta.get(poolKey);
  if (prev && prev.tunnelId !== tunnel.id) {
    await closeDriverPool(poolKey, prev.type);
  }
  poolMeta.set(poolKey, { type: config.type, tunnelId: tunnel.id });

  // Preserve original hostname as TLS servername (SNI + cert verification) when host is rewritten to 127.0.0.1.
  // RFC 6066 forbids IP literals in TLS SNI, so only set servername when config.host is a DNS name.
  const tlsServername =
    config.tls && net.isIP(config.host) === 0
      ? (config.tlsServername ?? config.host)
      : config.tlsServername;

  return {
    ...config,
    host: tunnel.localHost,
    port: tunnel.localPort,
    ...(tlsServername ? { tlsServername } : {}),
  };
}

export async function execQuery(
  poolKey: string,
  config: ConnectionConfig,
  sql: string
): Promise<QueryResult> {
  const effective = await resolveConnectionConfig(poolKey, config);
  switch (effective.type) {
    case "mysql":
      return queryMysql(poolKey, effective, sql);
    case "postgres":
      return queryPostgres(poolKey, effective, sql);
    case "clickhouse":
      return queryClickHouse(poolKey, effective, sql);
    default:
      throw new Error(`Use query tool for SQL databases. For ${effective.type}, use the dedicated tools.`);
  }
}

export async function execListTables(
  poolKey: string,
  config: ConnectionConfig
): Promise<string[]> {
  const effective = await resolveConnectionConfig(poolKey, config);
  switch (effective.type) {
    case "mysql":
      return listTablesMysql(poolKey, effective);
    case "postgres":
      return listTablesPostgres(poolKey, effective);
    case "clickhouse":
      return listTablesClickHouse(poolKey, effective);
    case "mongo":
      return listCollectionsMongo(poolKey, effective);
    default:
      throw new Error(`list_tables not supported for ${effective.type}`);
  }
}

export async function execDescribeTable(
  poolKey: string,
  config: ConnectionConfig,
  table: string
): Promise<QueryResult> {
  const effective = await resolveConnectionConfig(poolKey, config);
  switch (effective.type) {
    case "mysql":
      return describeTableMysql(poolKey, effective, table);
    case "postgres":
      return describeTablePostgres(poolKey, effective, table);
    case "clickhouse":
      return describeTableClickHouse(poolKey, effective, table);
    default:
      throw new Error(`describe_table not supported for ${effective.type}`);
  }
}

export async function queryRedis(
  poolKey: string,
  config: ConnectionConfig,
  command: string,
  args: string[]
): Promise<QueryResult> {
  const effective = await resolveConnectionConfig(poolKey, config);
  return driverQueryRedis(poolKey, effective, command, args);
}

export async function queryMongo(
  poolKey: string,
  config: ConnectionConfig,
  collection: string,
  filter: Record<string, unknown> = {},
  options: { limit?: number; projection?: Record<string, unknown> } = {}
): Promise<QueryResult> {
  const effective = await resolveConnectionConfig(poolKey, config);
  return driverQueryMongo(poolKey, effective, collection, filter, options);
}

export async function writeMongo(
  poolKey: string,
  config: ConnectionConfig,
  collection: string,
  operation: MongoWriteOp,
  args: { doc?: Record<string, unknown>; filter?: Record<string, unknown>; update?: Record<string, unknown> }
): Promise<QueryResult> {
  const effective = await resolveConnectionConfig(poolKey, config);
  return driverWriteMongo(poolKey, effective, collection, operation, args);
}

export type { MongoWriteOp };

export async function closeAll(): Promise<void> {
  poolMeta.clear();
  try {
    await Promise.allSettled([
      ...closingPools.values(),
      closeMysqlPools(),
      closePostgresPools(),
      closeRedisClients(),
      closeMongoClients(),
      closeClickHousePools(),
    ]);
  } finally {
    closingPools.clear();
    await closeAllTunnels();
  }
}
