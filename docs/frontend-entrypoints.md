# 前端入口与依赖核查

核查日期：2026-12-02。命令：`pnpm audit:web`；脚本：`scripts/audit-web-entrypoints.mjs`，已接入 CI Regression guards。

## 当前结果

- 177 个 TS/JS 源模块：148 个从 HTML 应用入口可达，26 个测试/设置入口，3 个仅测试可达模块。
- 仅测试可达并保留：BatchOperations.tsx、useModal.ts、usePagination.ts；这些尚未接入生产页面，不能计为已交付功能。
- 5 个环境声明文件单独列出，不按运行时模块判定。
- 无孤立模块、无法解析的本地导入、候选闲置生产依赖或侧栏缺失路由。
- 删除 17 个确认无应用/测试入口的模块；移除 clsx、tailwind-merge、react-window-infinite-loader 三个直接依赖。锁文件已离线更新。

## 页面与服务边界

侧栏 10 项均有路由：/、/downloads、/uploads、/files、/stats、/schedule、/sharing、/history、/settings、/profile。独立路由另有 /onboarding、/login、/share/:token，以及通配错误页。

当前没有独立 Workflow / Edge 页面。WorkflowEngine 仍被 App 登录初始化及 DownloadService 事件调用，WorkflowApiService 保留 API 适配。EdgeComputingService 仍被 DownloadService 用于自动恢复策略和自适应限速。保留实际调用的服务，不据此宣称独立管理页面或后端业务验收完成。

下载 Worker 通过 new URL('../workers/download.worker.ts', import.meta.url) 加载；Tailwind 通过 CSS @import 使用，两者均已纳入扫描识别。

## 扫描边界

这是保守的模块级扫描，不证明可达文件的每个导出均被使用。类型导入和 barrel 导出均作为边。使用现有 TypeScript 配置解析路径和别名，识别静态 import/export、字面量动态 import/require、import type、Vite Worker URL，以及 CSS 包引用。配置文件参与依赖使用检查。

非字面量动态导入或 import.meta.glob 会报出并阻止扫描通过，需补充解析规则。路由检查只比较当前 App.tsx 与 Sidebar.tsx 的字面量，不覆盖全部按钮、动态导航、权限或端到端业务。@types 包按隐式依赖保留，开发依赖不做未使用判定。

新孤立模块、候选闲置生产依赖、未解析本地导入或侧栏失配会使命令退出 1。脚本只报告候选，不删除文件。

## 本轮验证

- 入口扫描通过；临时负例确认孤立模块和缺失本地导入会使扫描失败，负例已清理。
- Web 类型检查、严格 lint、生产构建通过；22 个测试文件、299 项测试通过。
- 日志：.entrypoint-audit.log、.entrypoint-typecheck.log、.entrypoint-lint.log、.entrypoint-test.log、.entrypoint-build.log、.entrypoint-lockfile.log。
- 本机 Node 25.2.1 低于仓库要求的 26.14.0，存在 engine 警告；构建保留既有 sourcemap/插件耗时提示。
- 本轮未重跑全仓、数据库/Redis 集成测试，未部署 NAS。桌面验收及多 API 故障切换缺口不变；改动未提交、未发布。
