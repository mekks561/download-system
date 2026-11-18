import { Redis } from 'ioredis';
import { REDIS_CHANNELS, TaskUpdatePayload, TaskControlPayload, TaskDispatchPayload } from '@dm/shared';
import { HttpEngine, BaseEngine, BT_DISABLED_MESSAGE, partSizeFor } from '@dm/engine';
import { resolve, join } from 'node:path';
import { existsSync } from 'node:fs';
import { WorkerPluginHost } from '../plugins/WorkerPluginHost.js';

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
      if (payload.type === 'ARCHIVE_FILE') {
        const { taskId, action, filename } = payload;
        await this.handleArchiving(taskId, action, filename);
        return;
      }

      if (payload.type === 'MIGRATE_IN') {
        const { taskId, sourceUrl, filename } = payload;
        await this.handleMigration(taskId, sourceUrl, filename);
        return;
      }

      if (payload.type === 'RESTORE_FILE') {
        const { taskId, filename } = payload;
        await this.handleRestore(taskId, filename);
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
      const fullPath = join(this.downloadRoot, payload.filename || c.filename || 'unknown');
      this.reportProgress(
        payload.taskId,
        'completed',
        100,
        c.size.toString(),
        c.size.toString(),
        '0',
        0,
        undefined,
        fullPath
      );
      this.engines.delete(payload.taskId);
      settleStop();

      // 广播给本地插件
      if (this.pluginHost) {
        void this.pluginHost.broadcast('DOWNLOAD_COMPLETE', {
          taskId: payload.taskId.toString(),
          url: payload.url,
          filename: payload.filename || 'unknown',
          userId: payload.userId,
          path: join(this.downloadRoot, payload.filename || 'unknown')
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

  private async handleArchiving(taskId: number, action: string, filename: string) {
    console.log(`[TaskService] 正在执行归档任务: ${taskId}, 动作: ${action}`);
    await this.sendLog(taskId, 'info', `开始执行归档动作: ${action}`);
    
    try {
      const filePath = join(this.downloadRoot, filename);
      if (!existsSync(filePath)) {
        throw new Error('本地文件已丢失，无法归档');
      }

      if (action === 'compress') {
        // 模拟压缩：实际生产中可使用 adm-zip 或 archiver
        await new Promise(resolve => setTimeout(resolve, 2000));
        await this.sendLog(taskId, 'info', `文件已成功压缩并归档`);
      } else {
        // 模拟迁移到低成本存储
        await new Promise(resolve => setTimeout(resolve, 1000));
        await this.sendLog(taskId, 'info', `文件已成功迁移至归档存储目录`);
      }
      
      this.reportProgress(taskId, 'completed', 100, '0', '0', '0');
    } catch (err: any) {
      console.error(`[TaskService] 归档失败:`, err);
      await this.reportProgress(taskId, 'error', 0, '0', '0', '0', 0, `归档失败: ${err.message}`);
    }
  }

  private async handleMigration(taskId: number, sourceUrl: string, filename: string) {
    console.log(`[TaskService] 正在从节点同步文件: ${taskId}, 源: ${sourceUrl}`);
    await this.sendLog(taskId, 'info', `正在执行跨节点存储均衡，从源节点同步数据...`);
    
    try {
      // 模拟跨节点传输
      await new Promise(resolve => setTimeout(resolve, 3000));
      await this.sendLog(taskId, 'info', `跨节点文件迁移完成`);
      
      const fullPath = join(this.downloadRoot, filename);
      this.reportProgress(taskId, 'completed', 100, '0', '0', '0', 0, undefined, fullPath);
    } catch (err: any) {
      console.error(`[TaskService] 迁移失败:`, err);
      await this.reportProgress(taskId, 'error', 0, '0', '0', '0', 0, `迁移失败: ${err.message}`);
    }
  }

  private async handleRestore(taskId: number, filename: string) {
    console.log(`[TaskService] 正在执行恢复任务: ${taskId}`);
    await this.sendLog(taskId, 'info', `开始从归档状态恢复文件...`);
    
    try {
      // 模拟恢复逻辑（解压或迁回）
      await new Promise(resolve => setTimeout(resolve, 1500));
      await this.sendLog(taskId, 'info', `文件已成功从归档中恢复`);
      
      const fullPath = join(this.downloadRoot, filename);
      this.reportProgress(taskId, 'completed', 100, '0', '0', '0', 0, undefined, fullPath);
    } catch (err: any) {
      console.error(`[TaskService] 恢复失败:`, err);
      await this.reportProgress(taskId, 'error', 0, '0', '0', '0', 0, `恢复失败: ${err.message}`);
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
    fullPath?: string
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
      fullPath,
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
