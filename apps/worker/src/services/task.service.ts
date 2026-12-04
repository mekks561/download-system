import { Redis } from 'ioredis';
import { REDIS_CHANNELS, BT_DISABLED_MESSAGE, TaskUpdatePayload, TaskControlPayload, TaskDispatchPayload } from '@dm/shared';
import { HttpEngine, BaseEngine, partSizeFor } from '@dm/engine';
import { basename, resolve, join } from 'node:path';
import { WorkerPluginHost } from '../plugins/WorkerPluginHost.js';
import { transferFileFromUrl } from './file-transfer.js';
import { purgeDownloadFiles } from './file-purge.js';
import { getInternalSecret } from '../config/internal-secret.js';

export class TaskService {
  private redis: Redis;
  private workerId: string;
  private engines: Map<number, BaseEngine> = new Map();
  /** 暂停收尾中的任务：引擎 abort 到 paused 事件之间，.part 仍在写入、fd 未关闭 */
  private stopping: Map<number, { promise: Promise<void>; resolve: () => void }> = new Map();
  private downloadRoot: string;
  private pluginHost?: WorkerPluginHost;

  constructor(redis: Redis, workerId: string, pluginHost?: WorkerPluginHost) {
    this.redis = redis;
    this.workerId = workerId;
    this.pluginHost = pluginHost;
    
    const configured = process.env.DM_DOWNLOAD_ROOT?.trim();
    this.downloadRoot = resolve(configured && configured.length > 0 ? configured : join(process.cwd(), 'downloads'));
  }

  getActiveTaskCount() {
    return this.engines.size;
  }

  async init() {
    try {
      const sub = this.redis.duplicate();
      
      // 监听任务分发
      await sub.subscribe(`${REDIS_CHANNELS.TASKS_DISPATCH}:${this.workerId}`);
      // 监听任务控制
      await sub.subscribe(`${REDIS_CHANNELS.TASKS_CONTROL}:${this.workerId}`);

      sub.on('message', (channel, message) => {
        if (channel === `${REDIS_CHANNELS.TASKS_DISPATCH}:${this.workerId}`) {
          this.handleDispatch(message);
        } else if (channel === `${REDIS_CHANNELS.TASKS_CONTROL}:${this.workerId}`) {
          this.handleControl(message);
        }
      });

      console.log(`[TaskService] Listening for tasks & control on ${this.workerId}`);
    } catch (err) {
      console.warn(`[TaskService] Redis 订阅失败 (可能未就绪)，将无法接收实时任务分发:`, err);
    }
  }

  private async handleDispatch(message: string) {
    try {
      const payload = JSON.parse(message);
      
      // 工业化 2.0: 支持多种调度任务类型
      if (payload.type === 'MIGRATE_IN') {
        const { taskId, sourceUrl, filename } = payload;
        await this.handleMigration(taskId, sourceUrl, filename);
        return;
      }

      // 默认下载调度 (兼容旧版或无 type 字段)
      console.log(`[TaskService] Starting task: ${payload.taskId} (${payload.protocol})`);

      // BT 已下线：队列里可能残留历史磁力/种子任务，直接回报错误，不再尝试引擎。
      if (payload.protocol !== 'http') {
        await this.sendLog(payload.taskId, 'error', BT_DISABLED_MESSAGE);
        this.reportProgress(payload.taskId, 'error', 0, '0', '0', '0', 0, BT_DISABLED_MESSAGE);
        return;
      }

      await this.sendLog(payload.taskId, 'info', `Worker 接收到下载指令: ${payload.protocol}`);
      await this.launchTask(payload as TaskDispatchPayload);

    } catch (err) {
      console.error('[TaskService] Failed to handle dispatch:', err);
    }
  }

  /**
   * 创建并启动一个下载引擎（分发与恢复共用）。
   *
   * @param resumeFrom 已有 .part 的字节数；不传则从头下载（HttpEngine 以 'w' 打开临时文件）。
   */
  private async launchTask(payload: TaskDispatchPayload, resumeFrom?: number) {
    if (this.engines.has(payload.taskId)) return;

    const filename = payload.filename || 'download';
    const engine = new HttpEngine(this.downloadRoot);
    this.engines.set(payload.taskId, engine);

    // 事件回调只在「当前引擎仍是这个实例」时生效，避免暂停收尾的旧引擎覆盖新引擎状态。
    const isCurrent = () => this.engines.get(payload.taskId) === engine;
    const settleStop = () => {
      const stopping = this.stopping.get(payload.taskId);
      if (stopping) {
        stopping.resolve();
        this.stopping.delete(payload.taskId);
      }
    };

    engine.on('progress', (p) => {
      if (!isCurrent()) return;
      const progress = p.totalBytes > 0 ? Math.round((p.downloadedBytes / p.totalBytes) * 100) : 0;
      this.reportProgress(payload.taskId, 'downloading', progress, p.downloadedBytes.toString(), p.totalBytes.toString(), p.speed.toString(), p.peers);
    });

    engine.on('complete', (c) => {
      if (!isCurrent()) return;
      // 引擎遇到同名文件会自动改名，必须上报实际文件名与绝对路径，
      // 否则下载记录与物理落点会长期不一致（流式下载/删除都会找错文件）。
      // 实际文件名以落盘完整路径的 basename 为准，不依赖引擎 filename 字段语义。
      const fullPath = c.path || join(this.downloadRoot, c.filename || payload.filename || 'unknown');
      const actualName = basename(fullPath);
      this.reportProgress(
        payload.taskId,
        'completed',
        100,
        c.size.toString(),
        c.size.toString(),
        '0',
        0,
        undefined,
        fullPath,
        undefined,
        actualName
      );
      this.engines.delete(payload.taskId);
      settleStop();

      // 广播给本地插件
      if (this.pluginHost) {
        void this.pluginHost.broadcast('DOWNLOAD_COMPLETE', {
          taskId: payload.taskId.toString(),
          url: payload.url,
          filename: actualName,
          userId: payload.userId,
          path: fullPath
        });
      }
    });

    engine.on('error', (err) => {
      if (!isCurrent()) return;
      this.reportProgress(payload.taskId, 'error', 0, '0', '0', '0', 0, typeof err === 'string' ? err : err.message);
      this.engines.delete(payload.taskId);
      settleStop();
    });

    engine.on('paused', (p) => {
      if (!isCurrent()) return;
      this.reportProgress(payload.taskId, 'paused', 0, p.downloadedBytes.toString(), '0', '0');
      this.engines.delete(payload.taskId);
      settleStop();
    });

    engine.on('cancelled', () => {
      if (!isCurrent()) return;
      this.reportProgress(payload.taskId, 'cancelled', 0, '0', '0', '0');
      this.engines.delete(payload.taskId);
      settleStop();
    });

    await engine.start({
      id: payload.taskId,
      url: payload.url,
      filename,
      speedLimit: payload.limits?.speed,
      resumeFrom,
    });
  }

  private async handleMigration(taskId: number, sourceUrl: string, filename?: string) {
    await this.sendLog(taskId, 'info', `正在执行跨节点存储均衡，从源节点同步数据...`);

    if (!filename) {
      await this.reportProgress(taskId, 'migration_error', 0, '0', '0', '0', 0, '迁移指令缺少 filename，无法执行');
      return;
    }

    try {
      const result = await transferFileFromUrl({
        url: sourceUrl,
        root: this.downloadRoot,
        filename,
        secret: getInternalSecret(),
      });
      await this.sendLog(
        taskId,
        'info',
        `跨节点文件迁移完成: ${result.size} 字节${result.reused ? '（目标已存在同尺寸文件）' : ''}`
      );
      await this.reportProgress(
        taskId,
        'migrated',
        100,
        result.size.toString(),
        result.size.toString(),
        '0',
        0,
        undefined,
        result.path,
        result.reused
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[TaskService] 迁移失败:`, err);
      await this.reportProgress(taskId, 'migration_error', 0, '0', '0', '0', 0, `迁移失败: ${message}`);
    }
  }

  private async handleControl(message: string) {
    try {
      const payload = JSON.parse(message) as TaskControlPayload;
      console.log(`[TaskService] Received control: ${payload.taskId} -> ${payload.action}`);

      if (payload.action === 'resume') {
        await this.resumeTask(payload);
        return;
      }

      const engine = this.engines.get(payload.taskId);

      // delete 必须覆盖「引擎已不存在」的情况：任务完成时引擎已被移除，
      // 旧实现在这里直接 return，导致分布式删除已完成任务时不删物理文件。
      if (payload.action === 'delete') {
        if (engine) await engine.cancel();
        if (payload.filename) {
          const result = purgeDownloadFiles(this.downloadRoot, payload.filename);
          await this.sendLog(
            payload.taskId,
            'info',
            result.existed || result.partExisted ? '已清理任务物理文件' : '任务物理文件不存在，跳过清理'
          );
        }
        return;
      }

      if (!engine) return;

      if (payload.action === 'pause') {
        // 记录「正在停」的 Promise：abort 之后 paused 事件才到达，
        // 期间 .part 仍在写、fd 未关，resume 必须等它落地再续传。
        if (!this.stopping.has(payload.taskId)) {
          let resolveStop!: () => void;
          const promise = new Promise<void>((res) => { resolveStop = res; });
          this.stopping.set(payload.taskId, { promise, resolve: resolveStop });
          await engine.pause();
        }
        return;
      }

      // cancel / delete
      await engine.cancel();
    } catch (err) {
      console.error('[TaskService] Failed to handle control:', err);
    }
  }

  /**
   * 恢复下载：暂停后引擎已从 engines 中移除，这里用控制消息携带的分发参数
   * 重建引擎，并以现有 .part 大小作为续传起点（HTTP Range）。
   */
  private async resumeTask(payload: TaskControlPayload) {
    const { taskId } = payload;

    const stopping = this.stopping.get(taskId);
    if (stopping) await stopping.promise;

    if (this.engines.has(taskId)) {
      console.log(`[TaskService] Task ${taskId} 已在运行，忽略重复 resume`);
      return;
    }

    const dispatch = payload.dispatch;
    if (!dispatch) {
      await this.sendLog(taskId, 'warn', '收到恢复指令但缺少任务参数，无法重建下载引擎');
      return;
    }

    const resumeFrom = partSizeFor(this.downloadRoot, dispatch.filename || 'download');
    await this.sendLog(
      taskId,
      'info',
      resumeFrom > 0 ? `Worker 收到恢复指令，从 ${resumeFrom} 字节处续传` : 'Worker 收到恢复指令，从头开始下载',
    );
    await this.launchTask(dispatch, resumeFrom);
  }

  private async reportProgress(
    taskId: number, 
    status: string, 
    progress: number, 
    downloaded: string, 
    total: string, 
    speed: string,
    peers: number = 0,
    error?: string,
    fullPath?: string,
    migrationReused?: boolean,
    filename?: string
  ) {
    const update: TaskUpdatePayload = {
      taskId,
      workerId: this.workerId,
      status,
      progress,
      downloadedBytes: downloaded,
      totalBytes: total,
      speed,
      peers,
      error,
      filename,
      fullPath,
      migrationReused,
      timestamp: new Date().toISOString(),
    };

    if (error) {
      await this.sendLog(taskId, 'error', error);
    }

    await this.redis.publish(REDIS_CHANNELS.TASKS_UPDATES, JSON.stringify(update));
  }

  private async sendLog(taskId: number, level: 'info' | 'warn' | 'error', message: string) {
    const log = {
      taskId,
      workerId: this.workerId,
      level,
      message,
      timestamp: new Date().toISOString()
    };
    await this.redis.publish(REDIS_CHANNELS.TASKS_LOGS, JSON.stringify(log));
  }
}
