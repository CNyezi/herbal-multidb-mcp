# herbal-multidb-mcp

[中文文档](./README.zh-CN.md)

A multi-project database MCP server. Provides read-only access to MySQL, PostgreSQL, ClickHouse, Redis, and MongoDB through a single, unified interface.

Works with any MCP-compatible client: Claude Code, Cursor, Windsurf, Cline, Continue, etc.

## Features

- **Multi-project** — organize database connections by project; auto-selects when only one project is configured
- **Read-only by default** — MySQL, PostgreSQL, and ClickHouse classify statements per dialect instead of relying on AST parsing, then execute them in database read-only mode (MySQL: `START TRANSACTION READ ONLY`; PostgreSQL: `BEGIN READ ONLY` with one statement per request; ClickHouse: `readonly=2`, or `1` when the account is fixed at `readonly=1`). Set `allowWrite: true` per connection to enable writes (`DROP`/`TRUNCATE` always blocked)
- **Multi-database** — MySQL, PostgreSQL, ClickHouse, Redis, MongoDB in one server process
- **TLS/SSL support** — MySQL, PostgreSQL, ClickHouse, and Redis all support `tls: true` for managed/cloud databases; verified by default, with an explicit `tlsRejectUnauthorized: false` opt-out
- **SSH tunnel support** — any connection (`mysql`, `postgres`, `clickhouse`, `redis`, `mongo`) can tunnel through system `ssh` (reusing `~/.ssh/config`, `ssh-agent`, and `known_hosts`), with arbitrary `-o Key=Value` options and automatic tunnel rebuild on disconnect
- **Connection inheritance** — define a base connection and inherit host/port/user/password for other databases
- **Environment variable interpolation** — use `${VAR}` or `${VAR:-default}` in config
- **Cross-machine portable** — one config file, different values per machine

## Tools

| Tool | Description |
|------|------------|
| `list_projects` | List all projects and their connections |
| `list_connections` | List connections for a project |
| `query` | Execute SQL (MySQL / PostgreSQL / ClickHouse) |
| `list_tables` | List tables or collections |
| `describe_table` | Show table schema |
| `redis_query` | Execute Redis commands |
| `mongo_query` | Query a MongoDB collection |

## Quick Start

### 1. Configure

Create `~/.config/db-mcp/config.yaml`:

```yaml
projects:
  my-project:
    description: "My project databases"
    connections:
      main-db:
        type: mysql
        host: 127.0.0.1
        port: 3306
        database: my_db
        user: readonly
        password: your_password
      log-db:
        type: mysql
        database: my_log
        inherit: main-db          # reuses host/port/user/password from main-db
      cache:
        type: redis
        host: 127.0.0.1
        port: 6379
        password: redis_password
```

Protect the file:

```bash
chmod 600 ~/.config/db-mcp/config.yaml
```

### 2. Register in your MCP client

**Claude Code** — add to `~/.claude.json` (user-level) or project `.claude/settings.json`:

```json
{
  "mcpServers": {
    "db": {
      "command": "npx",
      "args": ["-y", "herbal-multidb-mcp"]
    }
  }
}
```

**Cursor** — add to `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "db": {
      "command": "npx",
      "args": ["-y", "herbal-multidb-mcp"]
    }
  }
}
```

Other clients follow the same pattern — any MCP client that supports stdio transport.

### From source (alternative)

```bash
git clone https://github.com/CNyezi/herbal-multidb-mcp
cd herbal-multidb-mcp
pnpm install && pnpm build
```

Then point your MCP client to `dist/index.js`.

## Config Reference

```yaml
projects:
  <project-name>:
    description: "Optional description"
    connections:
      <connection-name>:
        type: mysql | postgres | clickhouse | redis | mongo
        host: <hostname or IP>
        port: <port number>
        database: <database name>
        user: <username>
        password: <password or ${ENV_VAR}>
        description: "Optional connection description"
        allowWrite: false             # default false — set true to allow INSERT/UPDATE/DELETE
        tls: true                     # mysql/postgres/clickhouse/redis — enable TLS/in-transit encryption (e.g. AWS RDS, ElastiCache)
        tlsRejectUnauthorized: false  # default true (verified) — set false to skip cert verification
        inherit: <other-connection>   # inherit fields from another connection
        ssh:                          # optional — forward through system `ssh -N -L` before connecting
          host: <host or ~/.ssh/config alias>   # required
          user: <ssh username>                  # optional
          port: 22                              # optional
          identityFile: ~/.ssh/id_ed25519       # optional, supports ~ expansion
          options:                              # optional, passed as -o Key=Value (no whitespace/newlines)
            - "BindInterface=en0"
```

When `ssh` is configured:
- `host` and `port` on the connection specify the database address as seen from the SSH server side (e.g. `127.0.0.1:23001`).
- The server spawns system `ssh` (overridable via `HERBAL_MULTIDB_SSH_BIN`) with `ExitOnForwardFailure=yes`, `BatchMode=yes`, `ServerAliveInterval=30`, and `ServerAliveCountMax=3`, so `~/.ssh/config`, `ssh-agent`, and `known_hosts` work automatically.
- Tunnels are cached per connection, automatically rebuilt (along with the driver pool) if the SSH process exits, and cleaned up when the MCP process exits.
- If `tls: true` is also enabled and `host` is a hostname, the original hostname is preserved as the TLS `servername` (SNI and certificate verification).

Environment variables are interpolated at load time:
- `${VAR}` — replaced with the value of `VAR`
- `${VAR:-default}` — uses `default` if `VAR` is not set

## Security

In default read-only mode, MySQL, PostgreSQL, and ClickHouse do not rely on AST parsing. Instead, each query is classified by its dialect before being executed in database read-only mode:

- **MySQL**: `START TRANSACTION READ ONLY`
- **PostgreSQL**: `BEGIN READ ONLY`, accepting only one statement per request (via the extended query protocol); `set_config()` is blocked
- **ClickHouse**: `readonly=2` (falls back to `readonly=1` when the account is fixed at `readonly=1`)

Allowed read-only and diagnostic statements: `SELECT`, `WITH`, `VALUES`, `TABLE`, `SHOW`, `EXPLAIN`, `EXPLAIN ANALYZE` (MySQL/PostgreSQL — actually executes the query, so it is only allowed with `SELECT`/`WITH`/`VALUES`/`TABLE`), `DESCRIBE`/`DESC` (MySQL/ClickHouse), `EXISTS` (ClickHouse), and `CHECKSUM TABLE`/`TABLES` (MySQL).

| Protection | Default | With `allowWrite: true` |
|-----------|---------|------------------------|
| Read-only queries & diagnostics (`SELECT`, `WITH`, `VALUES`, `TABLE`, `SHOW`, `EXPLAIN`, `EXPLAIN ANALYZE` on queries, MySQL `CHECKSUM TABLE`, etc.) | Allowed | Allowed via AST parsing (if parseable and not `DROP`/`TRUNCATE`) |
| `INSERT` / `UPDATE` / `DELETE` | **Blocked** | Allowed |
| `DROP` / `TRUNCATE` | **Blocked** | **Still blocked** |
| Multi-statement SQL (`;` injection) | **Blocked** | **Still blocked** |
| File I/O | MySQL: `OUTFILE`, `DUMPFILE`, `LOAD_FILE`, `LOAD DATA`, `LOAD XML` **blocked** anywhere in query text (including strings); PG/ClickHouse: `INTO OUTFILE`/`DUMPFILE`, `LOAD_FILE`, `LOAD DATA` **blocked** outside strings | `INTO OUTFILE`/`DUMPFILE`, `LOAD_FILE`, `LOAD DATA` **still blocked** |
| Unrecognized / unparseable SQL (fail-closed) | Unrecognized statement types **blocked** | Unparseable SQL **blocked** (still uses AST parsing) |
| Redis write commands (SET, DEL, etc.) | **Blocked** | **Blocked** |
| MongoDB writes | **Blocked** | **Blocked** |

Table/collection names are validated against `[a-zA-Z_][a-zA-Z0-9_]*` to prevent injection.

The SQL guard is **fail-closed**: in default read-only mode, unrecognized statement types are rejected; `allowWrite: true` connections still use the previous AST parser (`node-sql-parser`) and reject queries it cannot parse. Still, **using a read-only database account is strongly recommended** as defense in depth.

## Publishing

Releases are automated via GitHub Actions:

```bash
# Bump version and tag
npm version patch   # or minor / major
git push --follow-tags
```

The CI pipeline runs tests, builds, and publishes to npm automatically.

## License

MIT
