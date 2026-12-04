# 桌面打包与启动

## 当前边界

桌面端继续使用 MariaDB / MySQL 兼容数据库，没有切换到 SQLite。
Redis 是 API 的必需服务，本次不内置 Redis。没有可用 Redis 时，程序显示配置错误并停止，不会打开无法工作的业务页面。

运行 `prepare:mariadb` 后，`apps/desktop/bin/win32/` 包含经过 SHA256 校验的完整官方分发。二进制不入库，新检出工作区仍需执行准备命令。门禁会拒绝占位文件、缺失的初始化工具、API 运行依赖或桌面资源。完成下面的真实安装测试前，不得把桌面端标记为“独立安装已验收”。

## 准备 Windows 安装包

1. 使用冻结锁文件安装依赖：`pnpm install --frozen-lockfile`，并生成 Prisma Client。
2. 运行 `pnpm build`，构建所有工作区包、API、主站、管理端和桌面外壳。
3. 运行 `pnpm --filter desktop prepare:mariadb`，从官方地址下载固定版本并核对仓库内锁定的 SHA256，再将完整 Windows 分发放入 `apps/desktop/bin/win32/`；版本和校验值见 `apps/desktop/scripts/mariadb-runtime.json`。脚本只会移走原 24 字节占位目录，不覆盖已有分发。也可手动放入完整、来源可信的分发，保留 `bin/mariadbd.exe`、初始化工具、`share/`、DLL 和许可证。不要只复制服务端 EXE。
4. 在同一 Windows 架构和 Node 运行环境执行 `pnpm --filter desktop prepare:runtime`。该命令复制已安装的生产依赖、编译产物、Prisma Client / CLI 和当前 Node 可执行文件到 `apps/desktop/dist-runtime/`，不运行安装脚本或下载包。工作区包的入口只在该隔离目录中改为编译后的 JavaScript，不更改开发用入口。
5. 运行 `pnpm --filter desktop test`、`pnpm --filter desktop typecheck` 和 `pnpm --filter desktop lint --max-warnings 0`。
6. 运行 `pnpm --filter desktop verify:mariadb`，使用随包 Node 和真实 MariaDB 在独立临时目录验证建库、全部迁移、Prisma 读写与重启后数据保留。该命令使用动态回环端口，不读取开发数据库配置；数据和日志保留在 `dist-downloads/verify-db space-*` 供诊断。
7. 运行 `pnpm --filter desktop package`。`beforePack` 也会在直接调用 electron-builder 时运行，避免绕过资源门禁。
8. 运行 `pnpm --filter desktop verify:mariadb --packaged`，对刚生成的 `win-unpacked/resources/` 中的数据库和 API 运行依赖重复冒烟验证。

准备运行目录失败时，`api-stage-*` 目录保留用于诊断，不会进入安装包。成功的 `dist-runtime/api` 不会被自动覆盖；重建前请将旧运行目录移走，再重新准备，避免残留旧依赖。

构建与安装目标的架构必须一致；当前门禁仅接受 Windows x64，并校验 MariaDB / Node 的 PE 架构与隔离验证记录，不能把本机编译的原生依赖跨平台或跨架构复制发布。

## 首次启动配置

开发模式读取仓库根 `.env`。安装后读取 Electron 用户数据目录中的 `desktop.env`；错误对话框会给出该用户数据目录下的日志路径。显式进程环境变量优先于文件。

至少配置可连接的 Redis：

```dotenv
REDIS_URL=redis://127.0.0.1:6379
```

使用外部数据库时，额外配置：

```dotenv
DATABASE_URL=mysql://desktop_user:replace-with-your-password@127.0.0.1:3306/download_manager
```

配置了 `DATABASE_URL` 时，桌面端不启动、初始化或终止数据库进程。API 启动前会向该数据库执行 `prisma migrate deploy`，请使用专用数据库与有迁移权限的账号，升级前做好备份。迁移失败会阻止 API 启动，不自动重置数据库或覆盖已有数据。

未配置 `DATABASE_URL` 时，桌面端使用随包 MariaDB，本地监听 `127.0.0.1:3307`，数据存于用户数据目录的 `db-data/`。初始化沿用现有的本地 root 无密码连接约定；正式分发前仍需完成数据库账户初始化与最小权限加固，不应将数据库端口暴露到局域网。

JWT、GM JWT、CSRF 和内部通信密钥首次运行时分别随机生成，持久化到 `runtime-secrets.json`，以后启动复用。可以通过环境配置覆盖；连接外部 Worker 时，`INTERNAL_SECRET` 必须与 Worker 配置一致。损坏的密钥文件不会被静默覆盖。

## 启动顺序与资源

- 检查数据库端口，初始化自有数据库并检测就绪；外部数据库跳过本地进程管理。
- 使用随包 Node 检查 Redis 真实连接及认证，再执行数据库迁移。
- API 使用用户数据目录存放下载、上传、插件及运行文件，绑定 `127.0.0.1`。
- 只有子进程仍存活且 `/api/health` 返回正确成功信封后，才打开主页面。
- 页面通过仅监听回环地址的 HTTP 服务加载，API、Cookie 和 Socket.IO 走同源代理。主站与管理端使用固定的 `WEB_PORT` / `ADMIN_PORT`（默认 3005 / 3006），保留重启前的浏览器存储；发生冲突时可在 `desktop.env` 修改端口。preload 使用构建后的 `out/preload/index.cjs`；不依赖系统 PATH 中的 Node 或源码 TS 加载器。
- 初始化失败、进程提前退出、端口冲突或启动超时会显示错误，并停止本程序启动的子进程；已有数据库文件不会被自动删除。

## 验收记录与剩余项

2026-12-01 已生成 Windows x64 NSIS 安装包，并分别对准备目录和 `win-unpacked/resources/` 通过真实 MariaDB 初始化、8 个数据库迁移、Prisma 读写和重启保留验证；打包目录内的随包 Node 也通过完整 API 模块加载验证。测试路径包含中文与空格，数据库迁移子进程的 PATH 不含系统 Node / pnpm。

2026-12-02 对 `dist-acceptance-20261202/win-unpacked/DM Download Manager.exe` 完成生产打包版业务验收，使用隔离 MariaDB、可达的 Redis 服务及全新 Electron 用户数据目录。8 项检查全部通过：创建目录、真实 CSRF 管理员初始化、设置保存、真实登录、HTTP 下载、暂停、HTTP Range 续传与 SHA256、优雅退出和重启数据保留。测试文件为 8 MiB，续传从 786432 字节处发出 Range 请求。验收报告位于 `apps/desktop/dist-downloads/business acceptance-vcd4Ge/packaged business-GguP42/report.json`。这验证了打包版可执行文件的业务链路，不等同于 NSIS 安装流程或干净机器验收。

以下发布门槛仍未完成：

- 在没有系统 Node / pnpm 的干净 Windows 环境中实际安装 NSIS 包并验证升级流程。
- 对 Redis 认证失败、数据库连接失败、端口占用、缺失资源和半成品数据库目录逐一验证失败提示及无残留进程；本次验收只验证了 Redis 可达时的启动。
- 验证安装目录不可写，以及下载、日志和升级在该场景的行为。
- 配置外部 Worker，验证实际下载路径及内部密钥一致性。
- 完成随包 MariaDB 账户初始化和最小权限加固，并为安装包配置代码签名。
- 桌面安装包不包含 Redis，不能宣称无需任何外部服务即可离线自举。
