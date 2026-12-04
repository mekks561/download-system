import 'dotenv/config';
import { createServer } from 'node:http';
import { app } from './app.js';
import { getGmJwtSecret } from './middleware/gm-auth.js';
import { getInternalSecret } from './config/internal-secret.js';
import { recoverInterrupted } from './services/download-engine.service.js';
import { initSocket } from './config/socket.js';
import { initScheduler } from './services/schedule-executor.service.js';
import { initPluginHost } from './config/plugin-host.js';
import { broadcastDiskUsage } from './services/resource.service.js';
import { workerManager } from './services/worker-manager.service.js';
import { taskObserver } from './services/task-observer.service.js';
import { DownloadManager } from './services/download-manager.service.js';
import { semanticSearchService } from './services/semantic-search.service.js';
import { autoScaler } from './services/auto-scaler.service.js';

// fail-fast：生产环境缺独立 GM_JWT_SECRET 时直接拒绝启动（开发环境允许临时密钥并告警）。
// 放到监听端口前，避免「服务已起、GM 登录一律失败」的带病运行。
getGmJwtSecret();
// fail-fast：生产环境缺 INTERNAL_SECRET 时直接拒绝启动，避免内部接口回退到公开默认密钥。
getInternalSecret();

const server = createServer(app);
initSocket(server);

// Scheme C: 分布式架构初始化
void workerManager;
void taskObserver;
DownloadManager.init();

// S4 插件系统：启动时可选装载本地插件（installed.json 缺失/目录缺失时为空注册表）。
void initPluginHost();

const PORT = process.env.PORT || 5001;
const HOST = process.env.HOST || '0.0.0.0';

server.listen(Number(PORT), HOST, () => {
  console.log(`Server running on port ${PORT} (${HOST})`);
  // 下载引擎的运行态在进程内存里，重启后已全部丢失：
  // 把上一轮残留的「下载中」记录回落成 paused，避免出现永远卡住的幽灵任务。
  void recoverInterrupted();
  // 初始化定时任务调度器
  void initScheduler();

  // 定时推送磁盘空间信息
  setInterval(() => {
    void broadcastDiskUsage();
  }, 10000); // 10秒推一次

  // 工业化 2.0: 语义搜索索引任务
  setInterval(() => {
    void semanticSearchService.startIndexing();
  }, 60000); // 每分钟扫一次

  // 工业化 2.0: AI 流量预测与自动扩容 (Auto-Scaler)
  if (process.env.ENABLE_AUTO_SCALER === 'true') {
    console.log('[AutoScaler] 正在启动 AI 自动伸缩监控...');
    void autoScaler.setAutoMode(true);
  }
});

export { app, server };
