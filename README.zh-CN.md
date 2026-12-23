# herbal-multidb-mcp

[English](./README.md)

多项目数据库 MCP 服务器。通过统一接口提供 MySQL、PostgreSQL、ClickHouse、Redis、MongoDB 的访问，默认只读保护。

适用于所有支持 MCP 协议的客户端：Claude Code、Cursor、Windsurf、Cline、Continue 等。

## 特性

- **多项目管理** — 按项目组织数据库连接；仅一个项目时自动选中
- **默认只读** — MySQL、PostgreSQL、ClickHouse 不再靠 AST 解析判断，而是按各自方言识别语句类型，再由数据库以只读方式执行（MySQL：`START TRANSACTION READ ONLY`；PostgreSQL：`BEGIN READ ONLY` 且一次只收一条语句；ClickHouse：`readonly=2`，账号固定为 `readonly=1` 时用 `1`）。可按连接设置 `allowWrite: true` 开启写操作（`DROP`/`TRUNCATE` 始终禁止）
- **多数据库** — 一个进程同时支持 MySQL、PostgreSQL、ClickHouse、Redis、MongoDB
- **TLS/SSL 支持** — MySQL、PostgreSQL、ClickHouse、Redis 均支持 `tls: true`，默认校验证书，需要跳过校验时显式设置 `tlsRejectUnauthorized: false`
- **SSH 隧道支持** — 所有数据库类型（MySQL、PostgreSQL、ClickHouse、Redis、MongoDB）均支持通过系统 `ssh` 建立本地端口转发，自动复用 `~/.ssh/config`、`ssh-agent` 与 `known_hosts`，支持透传 `-o Key=Value` 选项及断线自动重建
- **连接继承** — 定义基础连接，其他库继承 host/port/user/password
- **环境变量插值** — 配置中使用 `${VAR}` 或 `${VAR:-默认值}`
- **跨机器通用** — 一份配置文件，不同机器填不同值

## 工具列表

| 工具 | 说明 |
|------|------|
| `list_projects` | 列出所有项目及其连接 |
| `list_connections` | 列出某项目的连接 |
| `query` | 执行 SQL（MySQL / PostgreSQL / ClickHouse） |
| `list_tables` | 列出表或集合 |
| `describe_table` | 查看表结构 |
| `redis_query` | 执行 Redis 命令 |
| `mongo_query` | 查询 MongoDB 集合 |

## 快速开始

### 1. 创建配置

创建 `~/.config/db-mcp/config.yaml`：

```yaml
projects:
  my-project:
    description: "我的项目"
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
        inherit: main-db          # 继承 main-db 的 host/port/user/password
      cache:
        type: redis
        host: 127.0.0.1
        port: 6379
        password: redis_password
```

保护配置文件：

```bash
chmod 600 ~/.config/db-mcp/config.yaml
```

### 2. 注册到 MCP 客户端

**Claude Code** — 添加到 `~/.claude.json`（用户级）或项目 `.claude/settings.json`：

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

**Cursor** — 添加到 `.cursor/mcp.json`：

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

其他客户端类似，任何支持 stdio 传输的 MCP 客户端均可使用。

### 从源码安装（可选）

```bash
git clone https://github.com/CNyezi/herbal-multidb-mcp
cd herbal-multidb-mcp
pnpm install && pnpm build
```

然后将 MCP 客户端指向 `dist/index.js`。

## 配置参考

```yaml
projects:
  <项目名>:
    description: "可选描述"
    connections:
      <连接名>:
        type: mysql | postgres | clickhouse | redis | mongo
        host: <主机名或 IP>
        port: <端口>
        database: <数据库名>
        user: <用户名>
        password: <密码或 ${环境变量}>
        description: "可选连接描述"
        allowWrite: false             # 默认 false — 设为 true 允许 INSERT/UPDATE/DELETE
        tls: true                     # mysql/postgres/clickhouse/redis — 启用 TLS/传输加密（如 AWS RDS、ElastiCache）
        tlsRejectUnauthorized: false  # 默认 true（校验证书）— 设为 false 跳过证书校验
        inherit: <其他连接名>          # 继承另一个连接的字段
        ssh:                          # 可选 — 先通过系统 `ssh -N -L` 建立本地端口转发再连库
          host: <主机名或 ~/.ssh/config 别名>   # 必填
          user: <SSH 用户名>                    # 可选
          port: 22                              # 可选
          identityFile: ~/.ssh/id_ed25519       # 可选，支持 ~ 展开
          options:                              # 可选，原样作为 -o Key=Value 透传（不允许空白和换行）
            - "BindInterface=en0"
```

配置 `ssh` 时的说明：
- 连接上的 `host` 和 `port` 是从 SSH 服务器那一侧看到的数据库地址（例如 `127.0.0.1:23001`）。
- 服务直接调用系统 `ssh`（可通过环境变量 `HERBAL_MULTIDB_SSH_BIN` 覆盖），默认附带 `ExitOnForwardFailure=yes`、`BatchMode=yes`、`ServerAliveInterval=30`、`ServerAliveCountMax=3`，自动沿用 `~/.ssh/config`、`ssh-agent` 和 `known_hosts`。
- 隧道按连接缓存复用；SSH 进程意外退出后，下次查询会自动重建隧道和对应驱动连接池；MCP 进程退出时会自动清理所有 SSH 子进程。
- 若同时开启 `tls: true` 且原 `host` 为域名，会保留原域名作为 TLS 校验主机名（SNI / 证书校验）。

环境变量在加载时插值：
- `${VAR}` — 替换为 `VAR` 的值
- `${VAR:-默认值}` — `VAR` 未设置时使用默认值

## 安全机制

默认只读模式下，MySQL、PostgreSQL、ClickHouse 不再靠 AST 解析判断，而是按各自方言识别语句类型，再由数据库以只读方式执行：

- **MySQL**：`START TRANSACTION READ ONLY`
- **PostgreSQL**：`BEGIN READ ONLY`，且一次只收一条语句（通过 extended query 协议执行）；同时拦截 `set_config()`
- **ClickHouse**：`readonly=2`（账号固定为 `readonly=1` 时自动改为 `readonly=1`）

可用的只读与排查命令包括：`SELECT`、`WITH`、`VALUES`、`TABLE`、`SHOW`、`EXPLAIN`、`EXPLAIN ANALYZE`（MySQL/PostgreSQL，会真正执行查询，因此只能跟 `SELECT`/`WITH`/`VALUES`/`TABLE`）、`DESCRIBE`/`DESC`（MySQL/ClickHouse）、`EXISTS`（ClickHouse）、MySQL `CHECKSUM TABLE`/`TABLES`。

| 保护项 | 默认模式 | `allowWrite: true` |
|-------|---------|-------------------|
| 只读查询与排查命令（`SELECT`、`WITH`、`VALUES`、`TABLE`、`SHOW`、`EXPLAIN`、针对查询的 `EXPLAIN ANALYZE`、MySQL `CHECKSUM TABLE` 等） | 允许 | 沿用 AST 解析（可解析且非 `DROP`/`TRUNCATE` 时允许） |
| `INSERT` / `UPDATE` / `DELETE` | **禁止** | 允许 |
| `DROP` / `TRUNCATE` | **禁止** | **仍然禁止** |
| 多语句 SQL（`;` 注入） | **禁止** | **仍然禁止** |
| 文件 I/O | MySQL：查询文本任何位置出现 `OUTFILE`、`DUMPFILE`、`LOAD_FILE`、`LOAD DATA`、`LOAD XML` 均**禁止**（包括字符串里）；PG/ClickHouse：字符串外出现 `INTO OUTFILE`/`DUMPFILE`、`LOAD_FILE`、`LOAD DATA` **禁止** | `INTO OUTFILE`/`DUMPFILE`、`LOAD_FILE`、`LOAD DATA` **仍然禁止** |
| 无法识别 / 解析的 SQL（fail-closed） | 识别不出的语句类型**禁止** | 无法解析的 SQL **禁止**（仍沿用 AST 解析） |
| Redis 写命令（SET、DEL 等） | **禁止** | **禁止** |
| MongoDB 写操作 | **禁止** | **禁止** |

表名/集合名经正则校验 `[a-zA-Z_][a-zA-Z0-9_]*`，防止注入。

SQL 护栏采用 **fail-closed**：默认只读模式下，识别不出的语句类型会直接拒绝；`allowWrite: true` 连接仍沿用原来的 AST 解析方式（`node-sql-parser`），无法解析的 SQL 会被拒绝。仍建议配合**只读数据库账号**使用。

## 发布

通过 GitHub Actions 自动发布：

```bash
# 升版本并打 tag
npm version patch   # 或 minor / major
git push --follow-tags
```

CI 自动跑测试、构建、发布到 npm。

## 许可证

MIT
