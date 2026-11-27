# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

> 当前仓库版本为 3.2.0；本节记录 v3.2.0 之后的未发版变更，发布时再确定版本号。

### 🧪 测试基线
- **worker / engine / 核心服务**：补齐 vitest 测试基线，新增 cluster-controller、file-archive、storage-balancer、file-transfer、torrent-engine 用例，共 29 个（`2faa194d`）。

### 🚀 工业化 2.0 (重大架构与 AI 演进)
- **🤖 AI 驱动的核心能力**
  - **全局语义搜索 (Spotlight)**: 按下 `Alt+Shift+S` 唤起全屏 AI 搜索中心，支持跨节点、跨归档文件的模糊语义检索。
  - **智能资源治理**: 实现冷热数据自动识别，支持低频大文件一键归档与按需还原。
  - **插件安全审计**: AI 自动扫描上传插件的代码风险，拦截高风险恶意脚本。
  - **下载错误自愈 (Auto-healing)**: AI 诊断 403/404 等下载错误并自动执行修复逻辑。
  - **流量预测与伸缩**: AI 预测流量峰值，并通过 Docker Engine API 实际创建 / 回收 worker 容器（`DM_DOCKER_SCALING`，单 Docker 宿主，socket 经 docker-socket-proxy 代理）。
- **🌐 分布式高可用架构**
  - **Master-Worker 集群**: 节点自动发现、心跳监控及地域感知 (Geo-aware) 调度。
  - **故障自愈 (Failover)**: 节点离线时任务秒级重调度，确保存量下载不中断。
  - **存储平衡**: 跨节点大文件物理迁移，确保存储水位均衡。
- **💻 桌面端原生集成**
  - **系统深度桥接**: 原生托盘动态进度、系统级通知推送、全局快捷键支持。
  - **文件操作**: 原生目录选择器及资源管理器直接定位功能。
- **🔌 工业化插件系统**
  - **热同步机制**: 插件自动从 Master 同步至所有在线 Worker。
  - **沙箱隔离**: 强化 Worker 侧线程级沙箱，严格限制内存与 CPU 配额。

### 核心解耦
- **@dm/engine**: 提取独立下载核心包，支持事件驱动的 HTTP/HTTPS 下载；BT / 磁力 / .torrent 自 3.2.x 起正式不支持。
- **TaskObserver**: 基于 Redis 订阅的全局任务状态同步机制。

## [3.2.0] - 2026-10-13

### 新增
- **GM 管理后台插件中心**: 支持插件列表查看、实时启用/禁用状态切换及物理卸载。
- **上传审计分页**: GM 后台上传列表支持按用户 ID 过滤及服务端分页，优化大数据量下的浏览性能。
- **设置中心云同步**: 主站下载配置（下载目录、限速、并发数）现在以服务端数据库为权威源，支持跨设备同步。

### 优化
- **GM 强制取消联动**: GM 后台取消任务现在能真正中断下载引擎中的活跃 HTTP 数据流并清理临时文件。
- **容器化支持**: 重构 Dockerfile，适配 pnpm monorepo 结构，升级至 Node 20 环境。
- **文档清理**: 合并并清理了 `SPEC.md`、`KNOWN_ISSUES.md` 等历史冗余文档，建立了统一的技术规范体系。

## [3.0.0] - 2026-08-01

### 破坏性变更
- 删除 LowDB/SQLite 支持，仅支持 MySQL 8.0+
- 后端从 JavaScript 重写为 TypeScript
- 引入 Prisma ORM 替代 mysql2
- 项目结构改为 pnpm workspaces monorepo（apps/web + apps/api + packages/shared）
- 前后端共享 @dm/shared Zod schema 契约层（单一真相源）
- API 响应统一为 { success, data/error, timestamp } 信封格式

### 新增
- 数据契约层（@dm/shared）：8 实体 Zod schema + 枚举 + API 信封 + 错误码
- Prisma ORM + MySQL 8：8 张表（users/downloads/uploads/files/shares/schedules/schedule_logs/activities）
- 后端 TypeScript：9 个域（auth/download/upload/file/share/schedule/stats/gm/health）+ Zod 校验中间件
- OpenAPI 自动生成（zod-to-openapi）
- 四层测试金字塔：契约测试 + 单元测试 + 集成测试 + 前端组件测试
- 5 张新表补全数据模型：files/shares/schedules/schedule_logs/activities

### 迁移指南
- v2 → v3 为破坏性升级，旧 LowDB 数据需通过 `apps/api/scripts/migrate-legacy-data.ts` 迁移（独立迁移文档已随 v2 支持结束移除）

## [2.5.0] - 2026-07-20

### ✨ 新增功能

1. **OpenAPI 规范完善**
   - 增强 `openapi.json`，添加完整的 54 个 API 端点定义
   - 添加 19 个 Schema 定义（User、Download、Upload、File、Tag、Schedule、Share 等）
   - 完善所有端点的参数、请求体和响应结构
   - 添加 bearerAuth 安全认证要求

2. **Swagger UI 集成**
   - 支持 API 可视化和在线测试
   - 提供完整的认证流程文档

3. **环境配置模板**
   - 创建 `backend/.env.example` 生产环境配置模板
   - 创建 `gm-admin/backend/.env.example` GM 管理后台配置模板
   - 包含安全配置提示和占位符

4. **Docker 容器化支持**
   - 添加 `backend/Dockerfile` 后端容器配置
   - 添加 `docker-compose.yml` 完整服务编排（MySQL + Redis + Backend）

### 🐛 修复的问题

1. **ESLint 错误修复**
   - 修复 Promise 处理错误（添加 `void` 关键字）
   - 修复 TypeScript 类型断言问题
   - 修复 switch case 变量声明错误
   - 修复未使用的导入和变量

2. **代码质量改进**
   - 添加类型安全到 localStorage 解析
   - 修复 React 19 弃用警告（forwardRef）
   - 清理未使用的代码和临时文件

### 🔧 版本对齐

1. **后端版本更新**
   - 更新 `backend/package.json` 版本号从 0.1.0 至 2.5.0
   - 更新 `backend/package-lock.json` 版本号
   - 更新 `DEPLOYMENT.md` 文档版本号
   - 更新 `database/schema.sql` 版本号
   - 更新 `healthController.js` 默认版本号

2. **版本一致性检查**
   - 前端: 2.5.0 ✅
   - 后端: 2.5.0 ✅
   - OpenAPI: 2.5.0 ✅

### ✅ 测试验证

1. **后端单元测试**
   - 31 项测试全部通过
   - 调度逻辑测试（17项）
   - 调度控制器测试（14项）

2. **前端单元测试**
   - 220 项测试全部通过

3. **端到端冒烟测试**
   - 健康检查 API ✅
   - 用户注册/登录 ✅
   - 下载任务创建 ✅
   - OpenAPI 文档 ✅

### 📖 文档更新

1. **部署指南增强**
   - 添加部署回滚预案
   - 添加 Redis 配置要求
   - 添加降级模式说明

2. **已知问题文档**
   - 创建 `KNOWN_ISSUES.md` 记录安全漏洞和技术债务

### 🔒 生产环境安全配置要求

**⚠️ 部署前必须修改以下配置**

1. **后端 `.env` 文件**
   - `JWT_SECRET`: 修改为强随机密钥（建议 32+ 字符）
   - `MYSQL_PASSWORD`: 修改为安全密码
   - `REDIS_PASSWORD`: 设置 Redis 密码
   - `UPLOAD_PATH`: 设置正确的上传目录权限

2. **GM 管理后台 `.env` 文件**
   - `GM_JWT_SECRET`: 修改为强随机密钥
   - `MYSQL_PASSWORD`: 使用独立的数据库密码
   - `GM_DEFAULT_PASSWORD`: 修改默认管理员密码

3. **安全检查清单**
   - 确保 `.env` 文件不在版本控制中（已在 `.gitignore` 中）
   - 使用 HTTPS 协议
   - 配置适当的 CORS 策略
   - 设置安全的文件上传限制
   - 配置 Rate Limiting 防止暴力攻击

---

## [0.1.0] - 初始版本

- 基础下载管理功能
- 断点续传支持
- 基本 UI 界面