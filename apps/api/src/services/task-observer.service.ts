import { redisSub } from '../config/redis.js';
import { REDIS_CHANNELS, TaskUpdatePayload } from '@dm/shared';
import { emitDownloadProgress, emitDownloadComplete, emitDownloadFailed, emitSystemLog } from '../config/socket.js';
import * as downloadService from './download.service.js';
import * as fileService from './file.service.js';
import * as aiService from './ai.service.js';
import { pluginHost } from '../config/plugin-host.js';
import { autoHealing } from './auto-healing.service.js';
import { workerManager } from './worker-manager.service.js';
import axios from 'axios';

export interface SystemLogEntry {
  taskId?: string | number;
  workerId: string;
  level: string;
  message: string;
  timestamp: string;
}

export class TaskObserverService {
  private static instance: TaskObserverService;
  private logBuffer: SystemLogEntry[] = [];
  private readonly MAX_LOGS = 200;

  private constructor() {
    this.init();
  }

  static getInstance() {
    if (!this.instance) {
      this.instance = new TaskObserverService();
    }
    return this.instance;
  }

  getLogs() {
    return this.logBuffer;
  }

  private init() {
    void redisSub.subscribe(REDIS_CHANNELS.TASKS_UPDATES, REDIS_CHANNELS.TASKS_LOGS, (err: Error | null | undefined) => {
      if (err) console.error('[TaskObserver] Redis sub error:', err);
    });

    redisSub.on('message', (channel: string, message: string) => {
      void this.handleMessage(channel, message);
    });
  }

  private async handleMessage(channel: string, message: string) {
    try {
      if (channel === REDIS_CHANNELS.TASKS_UPDATES) {
        const update = JSON.parse(message) as TaskUpdatePayload;
        await this.handleUpdate(update);
      } else if (channel === REDIS_CHANNELS.TASKS_LOGS) {
        const log = JSON.parse(message) as SystemLogEntry;
        this.handleLog(log);
      }
    } catch (err) {
      console.error(`[TaskObserver] Failed to process ${channel}:`, err);
    }
  }

  private handleLog(log: SystemLogEntry) {
    // 工业化特性：集中日志处理
    // 在生产环境下可以写入专门的日志表或推送给 ELK
    const { taskId, workerId, level, message, timestamp } = log;
    console.log(`[TaskLog][${workerId}][Task:${taskId}][${level.toUpperCase()}] ${message} (${timestamp})`);
    
    // 存入内存缓冲供 GM 后台查看
    this.logBuffer.unshift(log);
    if (this.logBuffer.length > this.MAX_LOGS) {
      this.logBuffer.pop();
    }
    
    // 实时广播给在线的管理员
    emitSystemLog(log);
  }

  private async handleUpdate(update: TaskUpdatePayload) {
    const download = await downloadService.getDownloadByIdSimple(update.taskId);
    if (!download) return;

    const userId = download.userId;

    // 跨节点迁移结果：目标文件已落定后才切换 workerId，最后清理源节点副本
    if (update.status === 'migrated') {
      await this.handleMigrationComplete(update, download);
      return;
    }
    if (update.status === 'migration_error') {
      await this.handleMigrationFailed(update, download);
      return;
    }

    // 1. 插件生命周期自动化触发
    if (update.status === 'completed') {
      void pluginHost.broadcast('DOWNLOAD_COMPLETE', {
        taskId: update.taskId.toString(),
        url: download.url,
        filename: download.filename || 'unknown',
        userId,
        path: download.filename, // 这里的路径可能需要 Worker 信息，暂时用文件名
        workerId: update.workerId
      });
    } else if (update.status === 'error') {
      void pluginHost.broadcast('DOWNLOAD_ERROR', {
        taskId: update.taskId.toString(),
        url: download.url,
        userId,
        error: update.error || 'Unknown error'
      });
    }

    // 2. 实时推送与数据库更新
    if (update.status === 'completed') {
      emitDownloadComplete(userId, update.taskId, update.filename || download.filename || 'unknown');
      
      const metadataUpdate: Record<string, unknown> = {};
      if (update.fullPath) {
        metadataUpdate.fullPath = update.fullPath;
      }
      
      const [completedDownload] = await Promise.all([
        downloadService.completeDownloadInternal(update.taskId, {
          downloadedBytes: update.downloadedBytes,
          totalBytes: update.totalBytes,
          progress: update.progress,
          filename: update.filename,
        }),
        Object.keys(metadataUpdate).length > 0 
          ? downloadService.updateDownloadMetadataInternal(update.taskId, metadataUpdate)
          : Promise.resolve()
      ]);

      // 完成即登记 files 行（幂等）；失败只记录，不回滚已完成状态
      await fileService
        .registerDownloadFile({
          userId,
          downloadId: update.taskId,
          filename: completedDownload.filename || 'unknown',
          size: BigInt(Math.max(0, Math.trunc(completedDownload.totalBytes))),
        })
        .catch((err: unknown) => {
          console.error(`[TaskObserver] 登记 files 行失败 task=${update.taskId}:`, err);
        });
      
      // 3. 异步增强处理 (向量嵌入 + AI 分类)
      void (async () => {
        try {
          const textToEmbed = `${download.filename} ${download.url}`;
          
          // 并行执行 AI 任务以提升效率
          const [embedding, classification] = await Promise.all([
            aiService.generateEmbedding(textToEmbed),
            aiService.classifyFile(download.filename || 'unknown', download.url)
          ]);

          const metadataUpdate: Record<string, unknown> = {};
          
          if (embedding) {
            metadataUpdate.embedding = embedding;
            metadataUpdate.embeddedAt = new Date().toISOString();
          }

          if (classification) {
            metadataUpdate.aiCategory = classification.categoryId;
            metadataUpdate.aiPriority = classification.priority;
            metadataUpdate.aiReason = classification.reason;
            metadataUpdate.classifiedAt = new Date().toISOString();
            console.log(`[TaskObserver] AI 分类成功: ${update.taskId} -> ${classification.categoryId}`);
          }

          if (Object.keys(metadataUpdate).length > 0) {
            await downloadService.updateDownloadMetadataInternal(update.taskId, metadataUpdate);
          }
        } catch (err) {
          console.error('[TaskObserver] AI 异步处理失败:', err);
        }
      })();
    } else if (update.status === 'error') {
      emitDownloadFailed(userId, update.taskId, update.error || 'Unknown error');
      await downloadService.updateDownloadStatusInternal(update.taskId, 'error');
      
      // 4. 触发 AI 自动修复引擎
      void autoHealing.handleError(update.taskId, update.error || 'Unknown error');
    } else {
      const speedValue = parseFloat(update.speed) || 0;
      emitDownloadProgress(
        userId,
        update.taskId,
        update.progress,
        update.status,
        speedValue,
        update.peers
      );
    }
  }

  /**
   * 目标节点确认文件已落定：切换任务归属，再清理源节点副本。
   * 顺序不能反——先切库由源节点失效造成的读取失败是短暂的；
   * 先删源再切库则可能出现「库还指向源节点、源文件已没了」的空窗。
   */
  private async handleMigrationComplete(
    update: TaskUpdatePayload,
    download: { id: number; filename: string; metadata: unknown }
  ) {
    const metadata = (download.metadata as Record<string, unknown> | null) ?? {};
    const targetId = typeof metadata.migratingTo === 'string' ? metadata.migratingTo : null;
    if (!targetId || targetId !== update.workerId) {
      console.warn(`[TaskObserver] 忽略过期迁移结果: task=${update.taskId}, worker=${update.workerId}`);
      return;
    }

    const sourceId = typeof metadata.migratingFrom === 'string' ? metadata.migratingFrom : null;
    await downloadService.updateDownloadMetadataInternal(update.taskId, {
      workerId: update.workerId,
      migratedAt: new Date().toISOString(),
      migratingTo: null,
      migratingFrom: null,
      ...(update.fullPath ? { fullPath: update.fullPath } : {})
    });

    if (!sourceId || sourceId === update.workerId) return;
    if (update.migrationReused) {
      // 无法证明目标节点写入了独立副本（可能是共享卷或目标已有同名文件），保留源文件
      console.warn(`[TaskObserver] 迁移 ${update.taskId} 复用已有文件，跳过源副本清理`);
      return;
    }
    const source = workerManager.getWorker(sourceId);
    if (!source) {
      console.warn(`[TaskObserver] 源节点 ${sourceId} 不在线，保留迁移后的副本`);
      return;
    }

    try {
      const response = await axios.post(
        `http://${source.ip}:${source.port}/internal/purge-file`,
        { filename: download.filename },
        {
          headers: { 'X-Internal-Secret': process.env.INTERNAL_SECRET || 'default-secret' },
          timeout: 60000,
          validateStatus: () => true,
        }
      );
      const result = response.data as { success?: boolean; error?: string };
      if (response.status !== 200 || result.success !== true) {
        console.warn(
          `[TaskObserver] 源节点 ${sourceId} 副本清理失败，保留副本:`,
          result.error || response.status
        );
      }
    } catch (err) {
      console.warn(`[TaskObserver] 源节点 ${sourceId} 副本清理请求失败，保留副本:`, err);
    }
  }

  /** 迁移失败：清除迁移标记，任务仍由源节点提供，不影响下载状态 */
  private async handleMigrationFailed(
    update: TaskUpdatePayload,
    download: { id: number; metadata: unknown }
  ) {
    const metadata = (download.metadata as Record<string, unknown> | null) ?? {};
    if (metadata.migratingTo !== update.workerId) return;

    await downloadService.updateDownloadMetadataInternal(update.taskId, {
      migratingTo: null,
      migratingFrom: null,
      migrationError: update.error || 'Unknown error'
    });
  }
}

export const taskObserver = TaskObserverService.getInstance();
