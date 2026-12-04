# Download Manager (Industrialization 2.0)

一个现代化的、工业级分布式下载管理系统，具备 AI 驱动的治理能力与高可用集群架构。

## ✨ 核心特性 (Industrialization 2.0)

### 🤖 AI 智能驱动
- **语义搜索 (Spotlight)** - 按下 `Alt+Shift+S` 呼起全局 AI 搜索中心，支持跨节点、跨归档文件的模糊语义检索。
- **智能资源治理** - 自动识别冷热数据，提供一键归档压缩与按需还原建议。
- **下载自愈 (Auto-healing)** - AI 诊断 403/404 等下载错误并自动执行重试或镜像修复。
- **流量预测** - AI 预测未来 24 小时流量高峰，配合无人值守模式实现 Worker 自动伸缩。

### 🌐 分布式高可用
- **Master-Worker 架构** - 节点自动发现、负载均衡调度及地域感知 (Geo-aware) 重调度。
- **故障转移 (Failover)** - 节点离线时任务秒级重调度，确保存量下载不中断。
- **存储平衡** - 跨节点大文件物理迁移，确保存储空间水位均衡。

### 🔌 工业化插件系统
- **分布式热同步** - 插件自动从 Master 推送至所有 Worker 节点，无需手动配置。
- **AI 安全审计** - 插件上传即进行代码扫描，拦截高风险恶意脚本。
- **沙箱隔离执行** - 基于线程级沙箱，严格限制插件的内存与 CPU 配额。

### 💻 深度原生集成
- **桌面端增强** - 系统托盘动态进度、原生系统通知、全局快捷键支持。
- **文件穿梭** - 原生目录选择器支持，支持在资源管理器中直接定位已完成文件。

## 📦 当前版本能力边界

- **下载协议**：仅支持 HTTP / HTTPS 直链（含断点续传）。**BT / 磁力链接 / .torrent 种子自 3.2.x 起正式不支持**：前端入口已下线，`/api/downloads/parse` 与磁力/种子建任务返回 `400 BT_DISABLED`，worker 对队列中遗留的 BT 任务直接回报错误。根因是 WebTorrent 依赖的 `node-datachannel` 原生模块在 alpine(musl) 下无可用 prebuild；恢复需改用 debian-slim 基础镜像或补齐编译工具链并重新实测，这项工作需单独立项，不在 3.2.x 交付范围内。

## 🛠️ 技术栈

这是一个基于 **pnpm workspaces monorepo** 的全栈项目。

- **Master (API)**: Node.js, Express, Prisma, MariaDB (MySQL 兼容), Redis, Socket.IO, OpenAI API
- **Worker**: Node.js, FFmpeg, @dm/engine (HTTP)
- **Frontend**: React 19, Tailwind CSS 4, shadcn/ui, Zustand
- **Desktop**: Electron 32, IPC Bridge, Global Shortcuts
- **Shared**: Zod-based contract, shared schemas

## 🚀 快速开始

### 环境配置

1. **配置环境变量** (`apps/api/.env`):
   ```env
   OPENAI_API_KEY=your_key
   OPENAI_BASE_URL=https://api.openai.com/v1
   INTERNAL_SECRET=your_secret_for_worker_communication
   ```

2. **安装并启动**:
   ```bash
   pnpm install
   pnpm db:up          # 启动数据库 (Docker)
   pnpm db:migrate     # 数据库迁移
   ```

3. **启动开发环境**:
   ```bash
   pnpm dev:api        # 启动 Master
   pnpm dev:worker     # 启动 Worker
   pnpm dev:web        # 启动 Web 前端
   pnpm dev:shell      # 启动桌面外壳 (Electron)
   
   # 或者一键启动所有服务
   pnpm dev:all
   ```

📖 API 文档（Swagger UI）：http://localhost:5001/docs （由 `pnpm --filter api gen:openapi` 生成的 `apps/api/openapi.json` 驱动）

### 🖥️ 桌面客户端 (Desktop Shell)

> **发布状态：桌面独立安装包已生成，但尚未完成干净 Windows 安装与业务链路验收。** 准备目录和打包目录均已通过真实 MariaDB 初始化、8 个迁移、Prisma 读写与重启保留；桌面 API 仍需要可连接的 Redis，安装包尚未签名。步骤见 [桌面打包与启动](docs/desktop-packaging.md)。

桌面端提供了比浏览器更强大的原生集成体验：
- **单实例运行**: 防止多次启动冲突，自动激活已有窗口。
- **状态记忆**: 自动记住窗口大小和位置。
- **系统托盘**: 支持关闭窗口到托盘、实时下载进度预览。
- **全局搜索**: 无论应用是否聚焦，按下 `Alt+Shift+S` 即可唤起 AI 搜索。
- **阻止休眠**: 在有活跃下载任务时，自动阻止计算机进入睡眠状态。
- **Deep Linking**: 支持通过 `dm://` 协议唤起应用（如 `dm://add?url=...`）。

### 构建生产版本

```bash
pnpm build
```

### Docker 部署

首次部署先构建两级基础镜像，再构建业务镜像（api / web / admin / worker 均基于 `dm-deps`）：

```bash
docker build -f Dockerfile.sys  -t dm-sys:latest  .
docker build -f Dockerfile.deps -t dm-deps:latest .
docker compose build
docker compose up -d
```

数据库为 MariaDB（MySQL 兼容），由 `db` 服务提供；端口与凭据在根 `.env` 配置（参考 `.env.example`）。修改业务代码后仍需按同样顺序重建 `dm-deps` 与业务镜像。

### 容器级自动伸缩（可选）

`ENABLE_AUTO_SCALER=true`（AI 流量预测）与 `DM_DOCKER_SCALING=true`（容器级伸缩）同时开启后，api 会按预测的期望副本数，通过 Docker Engine API 创建 / 回收 worker 容器，且只管理带 `dm.managed-by=dm-api` 标签的容器。该链路已在 NAS 生产环境完成实测：扩容、缩容、归属接管与失败回收均验证通过，验证结束后环境已还原。

```bash
# .env：启用伸缩并配置下载目录（二选一）
DM_DOCKER_SCALING=true
DM_WORKER_DOWNLOAD_BIND=/volume1/docker/download-manager/data/downloads:/app/data/downloads
# 或 DM_WORKER_DOWNLOAD_VOLUME=<api 与 worker 共享的命名卷>

docker compose -f docker-compose.yml -f docker-compose.scale.yml up -d
```

叠加文件会自动把 `DM_DOCKER_HOST` 指向 `docker-socket-proxy`，无需在 `.env` 里手写；API 镜像、网络与副本上限等变量见 [.env.example](.env.example)。四个边界：

- **权限**：api 不挂载 `docker.sock`。叠加文件启动 `docker-socket-proxy`，只读持有 socket，仅放行 `/containers` 的 GET/POST/DELETE；images/networks/volumes/exec/secrets 全部拒绝。代理只加入 internal 网络 `dm-scale`，仅 api 可访问，web/worker 无法直达。残余风险：能调用 create 仍可指定任意 HostConfig，因此 api 应按特权组件对待；未启用代理时直连 socket 的降级路径只建议本机调试。
- **下载目录**：支持宿主绝对路径 bind 或预先存在的命名卷（api 与 worker 同时挂载）。该能力只作用于当前 Docker daemon（单机）；多主机场景 Docker API 无法保证卷共享，应改用 Kubernetes / Swarm，由编排层调度并挂载共享存储。
- **插件目录**：默认不挂载，worker 使用容器内可写目录，上线后由 Master 通过 `worker_online` 推送现有插件；如需跨重建缓存，可配置 `DM_WORKER_PLUGINS_BIND` 或 `DM_WORKER_PLUGINS_VOLUME`。
- **归属与回收**：容器带 `dm.managed-by=dm-api` / `dm.worker-id` 标签，api 重启后按标签重新接管，不依赖内存状态；每次伸缩前清理已退出或长期停留在 `created` 的残留容器；关闭自动模式时回收空闲自动 Worker，忙碌节点等任务结束后再处理。单轮扩容 ≤3、缩容 ≤5。

### 运行测试

```bash
pnpm test
```

- **测试基线**：`apps/api`、`apps/worker`、`packages/engine` 均已接入 vitest，`pnpm test` 会递归执行。除既有 API 单测与集成测试外，已覆盖容器伸缩参数与归属回收（cluster-controller）、归档动作（file-archive）、存储水位与迁移预算（storage-balancer）、文件搬运校验（file-transfer）以及 HTTP 下载引擎回归；BT / 磁力 / 种子能力已从当前版本移除。
- **类型检查**：`pnpm typecheck`，worker 与 engine 也已纳入。

> 集成测试依赖数据库：`pnpm db:up` 未启动时，涉及数据库的套件会自动跳过（不会让测试崩溃）；纯单元测试照常执行。依赖扫描请用 `pnpm audit --registry=https://registry.npmjs.org`（npmmirror 镜像不支持 audit 端点，会漏报）。

### 代码检查

```bash
pnpm lint
```

前端入口与依赖核查：`pnpm audit:web`（已接入 CI）；范围及保留模块见 [前端入口核查](docs/frontend-entrypoints.md)。

## 🏗️ 项目结构

```
download-manager/
├── apps/
│   ├── api/                  # Master 节点：调度、API、插件宿主
│   ├── worker/               # Worker 节点：物理下载、本地后处理
│   ├── web/                  # Web/PWA 前端
│   ├── desktop/              # Electron 桌面客户端
│   └── gm-admin/             # 资源治理/监控后台
├── packages/
│   ├── engine/               # 下载引擎核心 (HTTP)
│   ├── shared/               # 跨端共享通讯协议
│   └── plugin-sdk/           # 插件开发 SDK
├── docker-compose.yml        # 基础服务 (MariaDB, Redis)
├── docker-compose.scale.yml  # 可选：容器级 Worker 自动伸缩（docker-socket-proxy）
└── SPEC.md                   # 详细功能规范
```

## 📖 使用说明

### 下载文件
1. 点击「新建下载」按钮
2. 输入下载链接
3. 可选：设置优先级和文件名
4. 点击「开始下载」

### 上传文件
1. 拖拽文件到上传区域，或点击选择文件
2. 文件会自动开始上传
3. 可查看上传进度和状态

### 分享文件
1. 在文件列表中选择文件
2. 点击「分享」按钮
3. 设置密码保护和过期时间（可选）
4. 复制分享链接

### 调度任务
1. 点击「新建计划」按钮
2. 设置执行类型（一次性/每日/每周/每月）
3. 设置执行时间
4. 查看执行日志

## 🔒 安全特性

- JWT 令牌认证
- API 访问频率限制
- SQL 注入防护
- XSS 攻击防护
- 文件类型白名单验证

## 📊 性能指标

- 首屏加载时间：< 2秒
- 列表渲染：支持 10000+ 条数据
- 代码分割：首屏 JS Bundle < 1MB

## 📝 贡献指南

1. Fork 项目
2. 创建功能分支
3. 提交代码
4. 创建 Pull Request

## 📄 许可证

MIT License
