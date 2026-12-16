<div align="center">
  <img src="./assets/banner.svg" alt="token-monitor-portal banner" width="100%" />

  <p>
    <strong>简体中文</strong> | <a href="./README_EN.md">English</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Runtime-Node.js_%3E%3D_22.22.0-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22.22.0" />
    <img src="https://img.shields.io/badge/Database-node%3Asqlite_(WAL)-0ea5e9?style=flat-square&logo=sqlite&logoColor=white" alt="node:sqlite WAL" />
    <img src="https://img.shields.io/badge/Vendored_Hub-v0.109.0-ff4d9d?style=flat-square" alt="Vendored Hub v0.109.0" />
    <img src="https://img.shields.io/badge/Container-Read--Only_Rootfs_(UID_1000)-475569?style=flat-square&logo=docker&logoColor=white" alt="Read-Only Rootfs" />
    <img src="https://img.shields.io/badge/License-MIT-22c55e?style=flat-square" alt="License: MIT" />
  </p>
</div>

---

## 项目简介

`token-monitor-portal` 是专为 [Token Monitor](https://github.com/pmzz1/token-monitor) 构建的**多租户邀请码密钥网关、默认极简隐私用量存储与实时 AI Token 消耗排行榜门户**。

它以零侵入前置网关的形态部署在既有单租户 `token-monitor-hub` 实例前端：站长无需改动原有 Hub 容器的数据格式、密钥或客户端连接协议，即可通过独立管理员密码签发邀请码，让好友自助申领专属 `tm_u_...` 接入密钥并参与实时 Token 排行榜，同时从底层存储机制上彻底杜绝会话内容、项目路径、账号邮箱与主机隐私泄露。

---

## 核心特性

- **站长 Hub 零侵入透传（Owner Passthrough）**：站长客户端携带原有密钥访问网关时，经请求头清洗与常量时间哈希校验后无缝转发至上游 `OWNER_HUB_URL`；门户管理后台使用完全独立的管理员密码、严格的 `PUBLIC_ORIGIN` 校验、`__Host-tm_admin`（`HttpOnly; SameSite=Strict`）会话 Cookie 与 `X-CSRF-Token` 双重防护。
- **两项极简邀请码自助发卡**：新成员仅需填写展示昵称与管理员签发的邀请码（支持自定义公开邀请码、最大可用次数与过期时间），即可获取一次性展示的 `tm_u_...` Bearer 密钥；支持成员自助轮换密钥（轮换瞬间主动断开绑定旧密钥哈希的所有私有 SSE 流）与随时开关排行榜可见性。
- **默认极简隐私模式（`sync_mode = 'minimal'`）**：
  - 由封闭 Schema 的 `MinimalTenantStore` 直接落盘（单租户文件硬上限 `1 MiB`，超限时自动执行确定性裁剪：淘汰 30 天外的旧日桶并完整保留当日、当月及历史累计总额）。
  - 仅保留标准化模型名称（最多 32 项，长尾模型自动归入 `Other`）、利用 Node.js 22.22+ `JSON.parse` `context.source` 原文解析的 `BigInt` 精确整数 Token 数与微美元（`10^-6 USD`）成本、最多 370 天日粒度聚合桶及接收时间戳。
  - 设备标识通过租户独享盐值单向 HMAC-SHA256 匿名化为 `dev_<16hex>`（无逆向映射表）；对话标题与正文、会话列表、项目名、额度/账号邮箱/余额、主机名及操作系统信息在持久化前被彻底丢弃；桌面端读取接口返回空远端设备视图，避免客户端本地总额重复累加。
- **知情同意驱动的多端完整同步（`sync_mode = 'full'`）**：
  - 注册时默认关闭，仅可由成员本人显式确认隐私告知版本后开启（**对称知情同意原则**：管理员无权单方面将成员切换为 `full` 模式，调用将返回 `403 member_consent_required`，但管理员与成员均可随时降级回 `minimal` 并触发历史数据清洗）。
  - 由 `FullTenantManager` 按需拉起隔离的内嵌 Hub 实例（基于上游 `v0.109.0`，强制 `syncSessionTitles: false`），具备精确 `8,388,608` 字节（`8 MiB`）UTF-8 提交前配额拦截、有界 LRU 空闲实例回收，以及崩溃安全的 `downgrade_pending` / `upgrade_pending` 持久化状态机与墓碑优先（Tombstone-First）删除机制。
- **工作线程隔离的 W3C PNG 头像重编码**：客户端 `160x160` 裁切配合服务端 `worker_threads` 纯 Node.js W3C PNG 解析、反滤波与标准 8-bit RGBA 重编码管线，强制剥离 `eXIf`、`tEXt` 等全部辅助元数据块（尺寸 `<= 160x160`，体积 `<= 256 KiB`）；公开头像路由 `/portal/avatars/:id.png` 严格受榜单可见性门控，并下发 `Content-Security-Policy: default-src 'none'; sandbox` 与 `X-Content-Type-Options: nosniff`。
- **实时多维趋势榜单与生产级容器加固**：
  - 零外部字体 CDN（`style-src 'self'; font-src 'self'`）、零 `innerHTML`、全程 `BigInt` 精度格式化与实时 SSE 增量推送；总榜支持周期联动柱状图（14 日 / 12 周 / 12 月、AI 品牌比例着色与点击紧凑单位 `K/M/B` 详情），成员详情抽屉支持 `7d / 14d / 30d` 趋势切换与 30 日模型构成汇总。
  - 双端口物理隔离（公网业务端口 `17321` + 仅本机回环内部探针与备份端口 `17322`）、`flock -n` 单实例互斥锁、`read_only: true` 只读容器根文件系统、非特权 `USER 1000:1000`、`cap_drop: [ALL]`、封闭路由标签结构化日志，以及基于单调递增 `policy_backup_rev` 的单飞一致性热备份协调器（`BackupCoordinator`）。

---

## 系统架构与数据流

```mermaid
flowchart TB
    subgraph Clients["客户端与访问者"]
        OwnerCLI["站长 Token Monitor 客户端 (原始 Hub 密钥)"]
        MinCLI["成员客户端 - 默认极简模式 (tm_u_... 密钥)"]
        FullCLI["成员客户端 - 多端同步模式 (tm_u_... 密钥)"]
        Viewer["浏览器访客 / 成员设置 / 管理后台"]
    end

    subgraph Ingress["反向代理与可信网桥"]
        Proxy["Nginx / Cloudflare 反代 (禁用缓冲, 拦截 /portal/api/ready)"]
    end

    subgraph Portal["token-monitor-portal 容器进程 (Node.js >= 22.22, UID 1000:1000)"]
        PubSrv["公网 HTTP 服务 (0.0.0.0:17321)"]
        Gateway["多租户认证与头部清洗网关 (src/gateway.js)"]
        PortalAPI["门户 REST API 与 SSE 引擎 (src/server.js + src/snapshotEngine.js)"]
        AvatarPool["W3C PNG 清洗重编码工作线程 (src/avatar.js + avatarWorker.js)"]
        MinStore["封闭 Schema 极简存储 (src/minimalStore.js, <= 1 MiB, HMAC dev_*)"]
        FullPool["隔离内嵌 Hub LRU 实例池 (src/tenantManager.js + vendored v0.109.0, <= 8 MiB)"]
        RegDB[("SQLite WAL 注册中心 (portal-data/registry.db)")]
        IntSrv["内部回环服务 (127.0.0.1:17322 - /portal/api/ready & /internal/backup/run)"]
        Backup["单飞一致性备份协调器 (src/backupCoordinator.js)"]
    end

    subgraph Upstream["既有站长独立服务"]
        OwnerHub["上游单租户 token-monitor-hub (:17321)"]
    end

    OwnerCLI --> Proxy
    MinCLI --> Proxy
    FullCLI --> Proxy
    Viewer --> Proxy
    Proxy -->|"X-Real-IP (TRUSTED_INGRESS_CIDRS)"| PubSrv

    PubSrv -->|"/api/*"| Gateway
    PubSrv -->|"/portal/*"| PortalAPI
    PortalAPI --> AvatarPool
    PortalAPI <--> RegDB

    Gateway -->|"站长密钥透传"| OwnerHub
    Gateway -->|"sync_mode = minimal"| MinStore
    Gateway -->|"sync_mode = full"| FullPool

    MinStore --> PortalAPI
    FullPool --> PortalAPI
    OwnerHub -->|"定期轮询脱敏聚合"| PortalAPI

    IntSrv --> Backup
    Backup -->|"校验 policy_backup_rev 与无挂起迁移"| RegDB
    Backup -->|"原子快照归档"| MinStore
    Backup -->|"刷盘快照归档"| FullPool
```

---

## 目录结构

```text
token-monitor-portal/
├── public/                          # 零外部依赖前端静态资源（严格 CSP、无 innerHTML、BigInt 渲染）
│   ├── index.html                   # 排行榜主页、自助发卡/成员抽屉与管理员控制台视图
│   ├── style.css                    # 亮/暗双主题样式表（全局 >= 14px 字号下限与原生 1.25x 桌面缩放）
│   ├── app.js                       # SSE 实时订阅、比例品牌趋势柱状图、160x160 头像裁切与状态交互
│   └── favicon.{svg,png,ico}        # 双立方体站点图标资源
├── src/                             # Node.js >= 22.22 核心服务端模块（仅依赖 dotenv）
│   ├── server.js                    # 双端口 HTTP 服务、静态资源 CSP、成员/管理员 API 与优雅停机序列
│   ├── config.js                    # 文件/环境变量双模密钥加载与 IPv4/IPv6 BigInt CIDR 匹配器
│   ├── instanceLock.js              # 数据目录单实例排他锁保护
│   ├── db.js                        # node:sqlite WAL 注册表、邀请码并发扣减、墓碑状态与 policy_backup_rev
│   ├── gateway.js                   # 原始请求头严苛校验、查询参数凭据阻断与三路多租户路由网关
│   ├── minimalStore.js              # 封闭 Schema 极简隐私存储、HMAC 设备匿名化、1 MiB 确定性压缩与状态迁移
│   ├── tenantManager.js             # Full 模式内嵌 Hub LRU 生命周期池、8 MiB 配额与闲置驱逐
│   ├── sanitizer.js                 # 昵称规范化、模型前缀归并、32 项折叠与无头 Agent 时间戳回退清洗
│   ├── wireNumbers.js               # 基于 JSON.parse context.source 的 20 位精确十进制 BigInt 与微美元解析
│   ├── snapshotEngine.js            # 站长 + 多租户榜单快照合成与有界公开 SSE 广播引擎
│   ├── avatar.js                    # 头像并发许可控制、可见性门控映射表与条件提交校验
│   ├── avatarWorker.js              # worker_threads 纯 Node W3C PNG 解析、反滤波与无元数据重编码
│   ├── backupCoordinator.js         # ABA 版本校验、挂起迁移等待、7 天滚动保留的单飞原子备份器
│   ├── rateLimit.js                 # 有界内存滑动窗口限流器
│   └── fsUtil.js                    # 原子写文件与目录级 fsync 持久化工具
├── vendored/                        # 适配自上游 token-monitor v0.109.0 的独立内嵌 Hub 模块（供 Full 模式隔离调用）
├── scripts/
│   ├── deploy-portal.sh             # 宿主机发布与 min_compatible_schema_version 数据库防降级门控脚本
│   └── trigger-backup.js            # 容器内回环触发 127.0.0.1:17322/internal/backup/run 的定时备份脚本
├── tests/
│   └── portal.test.js               # 覆盖精度、并发竞态、隐私金丝雀、崩溃恢复、PNG 清洗与配额的 9 大集成测试套件
├── .env.example                     # 本地与生产环境变量配置模板
├── Dockerfile                       # 基于 node:22-alpine 固定摘要、UID 1000:1000 与 flock 守护的生产镜像定义
└── docker-compose.example.yml       # 只读根文件系统、cap_drop: ALL 与双网桥隔离的 Docker Compose 模板
```

---

## 核心接口概览

| 监听面 | 路由前缀 / 路径 | 认证方式 | 功能说明 |
| --- | --- | --- | --- |
| 公网端口 `:17321` | `/api/health`, `/api/ingest*`, `/api/stats*`, `/api/devices*`, `/api/history`, `/api/fixed-ranges`, `/api/sync/*`, `/api/subscriptions`, `/api/v2/subscriptions` | `Authorization: Bearer <KEY>` 或 `X-Token-Monitor-Secret`（禁止 URL 查询串传参） | 兼容 Token Monitor 客户端协议；按密钥自动分流至站长 Hub、`MinimalTenantStore` 或 `FullTenantManager` |
| 公网端口 `:17321` | `GET /portal/api/health` | 公开 | 门户存活检查（注：`/portal/api/ready` 在公网监听面恒返回 `404`） |
| 公网端口 `:17321` | `GET /portal/api/leaderboard` & `GET /portal/api/leaderboard/stream` | 公开 | 获取最新脱敏排行榜聚合快照与实时 SSE 增量流 |
| 公网端口 `:17321` | `POST /portal/api/register` | 公开 + IP 限流 + 邀请码 | 凭昵称与邀请码注册并签发一次性 `tm_u_...` 密钥 |
| 公网端口 `:17321` | `GET/PATCH /portal/api/me`, `POST /portal/api/me/rotate-key`, `GET/PUT/DELETE /portal/api/me/avatar` | `Authorization: Bearer tm_u_...` | 成员自助查询/修改资料、切换榜单可见性、升降级同步模式、轮换密钥与管理头像 |
| 公网端口 `:17321` | `GET /portal/avatars/:id.png` | 公开（受成员榜单可见性门控） | 输出经沙箱 CSP 隔离的无元数据 `160x160` PNG 头像 |
| 公网端口 `:17321` | `/portal/api/admin/{login,me,logout,invites*,users*,owner*,metrics}` | `__Host-tm_admin` Cookie + `X-CSRF-Token` + `Origin` 精确匹配 | 管理员管理邀请码、成员状态/设备配额/强制降级、站长展示名与运行指标（RSS、事件循环 P99 延迟） |
| 内部回环 `:17322` | `GET /portal/api/ready` | 仅容器本机 `127.0.0.1` | Docker `HEALTHCHECK` 就绪探针 |
| 内部回环 `:17322` | `POST /internal/backup/run` | 仅容器本机 `127.0.0.1` | 触发 `BackupCoordinator` 单飞一致性热备份 |

---

## 环境依赖与快速部署

### 环境要求

- **本地开发 / 直接运行**：Node.js `>= 22.22.0`（依赖原生 `node:sqlite` 与 `JSON.parse` reviver `context.source` 特性）
- **容器化生产部署**：Docker 与 Docker Compose（宿主机若使用 `scripts/deploy-portal.sh` 版本门控脚本需具备 `bash` 与 `python3`）

### 本地开发与测试

```bash
# 安装依赖（运行时仅单个 dotenv 依赖包）
npm ci

# 运行全量 9 组安全与集成测试套件
npm test

# 启动本地开发实例（需先配置上游或本地测试 Hub 密钥）
cp .env.example .env
# 编辑 .env，设置 TOKEN_MONITOR_SECRET、<PORTAL_ADMIN_PASSWORD>、PUBLIC_ORIGIN=http://localhost:17321 及 PORTAL_COOKIE_SECURE=0
npm start
```

### Docker 生产环境部署

#### 1. 初始化宿主机加密凭据与持久化目录（严格匹配容器 `UID 1000:1000`）

```bash
sudo install -d -m 0700 -o 1000 -g 1000 ./portal-data
sudo install -d -m 0700 -o 1000 -g 1000 ./secrets

# 将站长原 Hub 密钥与门户独立管理员密码分别写入以下文件（切勿提交至 Git）
printf '%s\n' '<OWNER_HUB_SECRET>' | sudo tee ./secrets/owner_hub_secret >/dev/null
printf '%s\n' '<PORTAL_ADMIN_PASSWORD>' | sudo tee ./secrets/portal_admin_password >/dev/null

sudo chown 1000:1000 ./secrets/owner_hub_secret ./secrets/portal_admin_password
sudo chmod 0400 ./secrets/owner_hub_secret ./secrets/portal_admin_password
sudo chmod 0500 ./secrets
```

#### 2. 配置 `docker-compose.yml` 并通过防回滚门控发布

复制 [`docker-compose.example.yml`](./docker-compose.example.yml) 为 `docker-compose.yml`，按实际环境修改 `PUBLIC_ORIGIN=https://token.<YOUR_DOMAIN>`、`OWNER_HUB_URL` 与内网网桥 `TRUSTED_INGRESS_CIDRS`：

```bash
# 构建镜像
docker compose build

# 推荐通过防降级门控脚本发布（自动校验目标镜像 APP_SCHEMA_VERSION >= registry.db 的 min_compatible_schema_version）
COMPOSE_FILE=./docker-compose.yml \
DB_PATH=./portal-data/registry.db \
bash scripts/deploy-portal.sh local/token-monitor-portal:v1
```

#### 3. 反向代理（Nginx / Cloudflare）关键安全配置

将公网流量反代至容器 `17321` 端口时，请确保满足以下四项要求：

1. **阻断外部探测就绪路由**：在 Nginx 对 `/portal/api/ready` 直接 `return 404;`（公网监听端口自身亦会拦截）。
2. **关闭请求与响应缓冲**：设置 `proxy_buffering off; proxy_request_buffering off;`，保障 SSE 实时流低延迟推送与有界请求体流式限流生效。
3. **仅从可信网桥透传客户端真实 IP**：将 Nginx 所在 Docker 网桥网段列入 `TRUSTED_INGRESS_CIDRS`，并传递经校验的 `X-Real-IP` 请求头（网关会自动剥离外部伪造的转发头）。
4. **绕过动态路由缓存**：对 `/portal/*` 与 `/api/*` 禁用 CDN 缓存。

#### 4. 配置宿主机定时一致性热备份

在宿主机 `cron` 或 `systemd.timer` 中通过容器内部回环接口触发原子备份（自动保留最近 7 天快照，且始终至少保留最新一份快照）：

```bash
docker compose exec -T token-monitor-portal node /app/scripts/trigger-backup.js </dev/null
```

---

## 配置项与环境变量参考

| 环境变量 | 默认值 | 必填 | 说明 |
| --- | --- | --- | --- |
| `OWNER_SECRET_FILE` | — | 二选一 | 生产推荐：挂载的站长上游 Hub 密钥文件路径（如 `/run/portal-secrets/owner_hub_secret`） |
| `TOKEN_MONITOR_SECRET` | — | 二选一 | 仅限本地开发：直接通过环境变量传入站长上游 Hub 密钥（若设置了 `OWNER_SECRET_FILE` 则优先读文件） |
| `ADMIN_PASSWORD_FILE` | — | 二选一 | 生产推荐：挂载的门户独立管理员密码文件路径（如 `/run/portal-secrets/portal_admin_password`） |
| `PORTAL_ADMIN_PASSWORD` | — | 二选一 | 仅限本地开发：直接通过环境变量传入门户独立管理员密码 |
| `PORTAL_HOST` | `0.0.0.0` | 否 | 公网网关与门户 HTTP 绑定地址 |
| `PORTAL_PORT` | `17321` | 否 | 公网网关与门户 HTTP 监听端口 |
| `PORTAL_INTERNAL_HOST` | `127.0.0.1` | 否 | 内部就绪探针与备份触发器绑定地址（严禁暴露至公网） |
| `PORTAL_INTERNAL_PORT` | `17322` | 否 | 内部就绪探针与备份触发器监听端口 |
| `PORTAL_DATA_DIR` | `./portal-data` | 否 | 持久化数据目录（存放 `registry.db`、租户目录、`avatars/`、`backups/` 与实例锁） |
| `OWNER_HUB_URL` | `http://token-monitor-hub:17321` | 否 | 既有单租户站长 Token Monitor Hub 内网访问地址 |
| `OWNER_DATA_FILE` | `""` | 否 | 可选只读挂载的站长 `devices.json` 路径（供一致性热备份一并归档） |
| `PUBLIC_ORIGIN` | `http://localhost:17321` | 生产必填 | 浏览器访问门户的精确外部 Origin（如 `https://token.<YOUR_DOMAIN>`），用于管理员登录与写操作强校验 |
| `TRUSTED_INGRESS_CIDRS` | `127.0.0.1/32,::1/128` | 否 | 允许信任 `X-Real-IP` 请求头的反向代理 CIDR 列表（支持 IPv4 与 IPv6，逗号分隔） |
| `PORTAL_COOKIE_SECURE` | `1`（非 `0` 即开启） | 否 | 开启时管理员 Cookie 使用 `__Host-tm_admin; Secure`；本地纯 HTTP 调试时需显式设为 `0` |
| `BOOTSTRAP_OWNER_VISIBLE` | `0`（设为 `1` 开启） | 否 | 首次初始化数据库时是否默认将站长显示在公开排行榜上 |
| `OWNER_DEFAULT_NICKNAME` | `nosleep` | 否 | 首次初始化数据库时的站长默认展示昵称（`.env.example` 示例为 `owner`，可在后台随时修改） |
| `MAX_ACTIVE_FULL_HUBS` | `16` | 否 | 同时驻留内存的 `full` 模式内嵌 Hub 实例上限（超出时自动按 LRU 驱逐空闲无连接实例） |
| `MAX_TENANT_UPLOAD_CONCURRENCY` | `10` | 否 | 租户并发上传上报请求上限 |
| `MAX_PUBLIC_SSE` | `100` | 否 | 公开排行榜 SSE（`/portal/api/leaderboard/stream`）最大并发连接数 |
| `MAX_PRIVATE_SSE` | `64` | 否 | 成员客户端私有统计 SSE（`/api/stats/stream`）全局最大并发连接数 |
| `TENANT_IDLE_EVICT_MS` | `1800000` (30 分钟) | 否 | `full` 模式内嵌 Hub 实例空闲回收超时时间（毫秒） |
| `TENANT_PERSIST_INTERVAL_MS` | `30000` (30 秒) | 否 | `full` 模式内嵌 Hub 定期刷盘周期（毫秒） |
| `OWNER_POLL_INTERVAL_MS` | `30000` (30 秒) | 否 | 榜单快照引擎轮询上游站长 Hub 最新统计的间隔（毫秒） |
| `ADMIN_SESSION_TTL_MS` | `28800000` (8 小时) | 否 | 管理员登录会话有效期（毫秒） |
| `BACKUP_TRIGGER_TIMEOUT_MS` | `120000` (2 分钟) | 否 | `scripts/trigger-backup.js` 请求内部备份接口的超时阈值（毫秒） |

---

## 自动化测试与运维故障排查

### 运行自动化安全测试套件

执行 `npm test` 将运行 `tests/portal.test.js` 中的 9 大端到端测试套件，涵盖：
1. 原始报文 `BigInt` 精确整数 Token 与微美元无损解析；
2. 邀请码高并发原子扣减与防超发竞态；
3. `minimal` 默认隐私模式磁盘落盘金丝雀断言（确保绝无邮箱、主机名、项目名、会话标题残留）；
4. 容量边界夹具与 `unlink` 后崩溃自愈恢复；
5. 一致性热备份 ABA 版本检测与恢复期故障关闭对账；
6. W3C PNG 全滤波器还原与辅助元数据块剥离重编码；
7. 头像上传期间密钥轮换/权限变更的条件提交拦截；
8. `full` 模式精确 `8 MiB` 配额强制校验；
9. 前端严格 CSP 响应头与全局 `>= 14px` 字号下限校验。

### 常见故障排查

1. **管理员登录或后台操作返回 `403 invalid_origin` / 登录后刷新仍未认证**：
   - 检查环境变量 `PUBLIC_ORIGIN` 是否与浏览器地址栏协议、域名、端口完全一致（不含末尾斜杠，例如 `https://token.<YOUR_DOMAIN>`）。
   - 若在本地使用 `http://localhost:17321` 调试，必须设置 `PORTAL_COOKIE_SECURE=0`，否则浏览器会拒绝存储带 `__Host-` 前缀与 `Secure` 标记的 Cookie。
2. **容器启动时报权限错误或 `flock` 退出**：
   - 容器以非 root `1000:1000` 及只读根文件系统运行，请确认宿主机 `./portal-data` 对 `1000:1000` 可读写（`0700`），且 `./secrets/*` 文件属主为 `1000:1000`（`0400`）。
   - 若同一 `./portal-data` 目录已有另一个门户进程持有 `.portal-instance.lock`，`flock -n` 会立即拒绝双实例并发启动以保护 SQLite WAL 数据一致性。
3. **执行 `trigger-backup.js` 返回 `HTTP 409`（进程退出码 `2`）**：
   - 表示当前已有单飞备份任务正在运行，或恰好有租户处于 `downgrade_pending` / `upgrade_pending` 同步模式切换临界区且超过等待窗口，待下一轮定时任务重试即可。
4. **`scripts/deploy-portal.sh` 报错拒绝部署镜像**：
   - 脚本检测到目标镜像声明的 `APP_SCHEMA_VERSION` 低于现有 `registry.db` 记录的 `min_compatible_schema_version`，从而阻止不兼容旧代码挂载高版本隐私 Schema 数据库。请升级至匹配版本的镜像。

---

## 许可证与致谢

- 本项目基于 **MIT License** 开源（详见 [`LICENSE`](./LICENSE) 与 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)）。
- `vendored/src/` 目录包含适配自上游 MIT 开源项目 [pmzz1/token-monitor](https://github.com/pmzz1/token-monitor)（`v0.109.0`）的独立 Hub 模块，用于支撑成员自选开启的多端隔离同步能力。
