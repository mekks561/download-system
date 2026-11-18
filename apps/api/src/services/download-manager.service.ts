import { detectProtocol, isBtProtocol, BT_DISABLED_MESSAGE } from '../utils/protocol.js';
import * as downloadService from './download.service.js';
import * as httpEngine from './download-engine.service.js';
import * as torrentEngine from './torrent-engine.service.js';
import { getDiskUsage } from './resource.service.js';
import { AppError } from '../utils/errors.js';
import { workerManager } from './worker-manager.service.js';
import { redis } from '../config/redis.js';
import { REDIS_CHANNELS, TaskDispatchPayload, TaskControlPayload } from '@dm/shared';
import axios from 'axios';
import type { Response } from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** 任务 metadata 里与调度相关的字段（其余字段透传） */
type TaskMetadata = { workerId?: string } & Record<string, unknown>;

/**
 * 下载任务管理中心（Master 逻辑）。
 * 负责任务的校验、分发（Local/Worker）及状态控制。
 */
export class DownloadManager {
  /**
   * 初始化管理器，监听 Failover 事件
   */
  static init() {
    workerManager.on('worker_offline_failover', (payload: unknown) => {
      const { taskId, userId } = payload as { taskId: number; userId: number };
      console.log(`[DownloadManager] Failover: Re-dispatching task ${taskId} for user ${userId}`);
      DownloadManager.start(taskId, userId).catch((err: unknown) => {
        console.error(`[DownloadManager] Failover failed for task ${taskId}:`, err);
      });
    });
    console.log('[DownloadManager] Failover listener initialized');
  }

  /**
   * 启动下载任务
   */
  static async start(id: number, userId: number) {
    const download = await downloadService.getDownloadById(id, userId);

    // BT 已下线：历史上创建过的磁力/种子任务也不允许再启动，直接给出明确原因，
    // 而不是分发给 worker 后失败或落回本地空壳引擎。
    const protocol = detectProtocol(download.url);
    if (isBtProtocol(protocol)) {
      throw new AppError('BT_DISABLED', 400, BT_DISABLED_MESSAGE);
    }
    
    // 如果任务已经绑定了 Worker，且该 Worker 在线，则发送 resume 指令。
    // resume 必须带上完整分发参数：Worker 暂停后已释放引擎，只有 taskId 无法重建下载。
    const metadata = (download.metadata ?? {}) as TaskMetadata;
    if (metadata.workerId) {
      const worker = workerManager.getWorker(metadata.workerId);
      if (worker) {
        const payload: TaskControlPayload = {
          taskId: id,
          action: 'resume',
          dispatch: {
            taskId: id,
            userId,
            url: download.url,
            protocol: 'http',
            filename: download.filename || undefined,
            metadata: download.metadata,
          },
        };
        await redis.publish(`${REDIS_CHANNELS.TASKS_CONTROL}:${worker.workerId}`, JSON.stringify(payload));
        return;
      }
    }

    // 1. 调度选择 Worker
    const bestWorker = await workerManager.getBestWorker(download.url);

    if (bestWorker) {
      console.log(`[DownloadManager] Dispatching task ${id} to worker ${bestWorker.workerId}`);
      
      // 校验 Worker 磁盘空间
      if (download.totalBytes > 0n && BigInt(bestWorker.diskUsage.available) < download.totalBytes) {
        throw new AppError('DISK_FULL', 400, `Worker ${bestWorker.workerId} 磁盘空间不足`);
      }

      const payload: TaskDispatchPayload = {
        taskId: id,
        userId: userId,
        url: download.url,
        protocol: 'http',
        filename: download.filename || undefined,
        metadata: download.metadata
      };

      // 更新任务记录，绑定 WorkerId
      await downloadService.updateDownload(id, userId, { 
        metadata: { ...metadata, workerId: bestWorker.workerId } 
      });

      // 发布任务
      await redis.publish(`${REDIS_CHANNELS.TASKS_DISPATCH}:${bestWorker.workerId}`, JSON.stringify(payload));
      return;
    }

    // 2. 无可用 Worker 时回退到 Local 逻辑
    console.log(`[DownloadManager] No workers available, fallback to local for task ${id}`);
    // ... 原有 Local 逻辑保持不变
    if (download.totalBytes > 0n) {
      const disk = await getDiskUsage();
      if (disk && BigInt(disk.available) < download.totalBytes) {
        throw new AppError('DISK_FULL', 400, `服务器本地磁盘空间不足`);
      }
    }

    // 到这里只剩 HTTP 直链（BT 已在入口拒绝）
    await httpEngine.start(id, userId);
  }

  /**
   * 暂停下载任务
   */
  static async pause(id: number, userId: number) {
    const download = await downloadService.getDownloadById(id, userId);
    const metadata = (download.metadata ?? {}) as TaskMetadata;

    if (metadata.workerId) {
      const payload: TaskControlPayload = { taskId: id, action: 'pause' };
      await redis.publish(`${REDIS_CHANNELS.TASKS_CONTROL}:${metadata.workerId}`, JSON.stringify(payload));
      return;
    }

    const protocol = detectProtocol(download.url);
    if (isBtProtocol(protocol)) {
      await torrentEngine.pauseTorrent(id, userId);
    } else {
      await httpEngine.pause(id, userId);
    }
  }

  /**
   * 取消下载任务
   */
  static async cancel(id: number, userId: number) {
    const download = await downloadService.getDownloadById(id, userId);
    const metadata = (download.metadata ?? {}) as TaskMetadata;

    if (metadata.workerId) {
      const payload: TaskControlPayload = { taskId: id, action: 'cancel' };
      await redis.publish(`${REDIS_CHANNELS.TASKS_CONTROL}:${metadata.workerId}`, JSON.stringify(payload));
      return;
    }

    const protocol = detectProtocol(download.url);
    if (isBtProtocol(protocol)) {
      await torrentEngine.cancelTorrent(id, userId);
    } else {
      await httpEngine.cancel(id, userId);
    }
  }

  /**
   * 删除任务及其关联文件
   */
  static async remove(id: number, userId: number) {
    const existing = await downloadService.getDownloadById(id, userId);
    const metadata = (existing.metadata ?? {}) as TaskMetadata;

    if (metadata.workerId) {
      const payload: TaskControlPayload = { taskId: id, action: 'delete' };
      await redis.publish(`${REDIS_CHANNELS.TASKS_CONTROL}:${metadata.workerId}`, JSON.stringify(payload));
    } else {
      const protocol = detectProtocol(existing.url);
      if (isBtProtocol(protocol)) {
        await torrentEngine.cancelTorrent(id, userId).catch(() => undefined);
      } else {
        await httpEngine.cancel(id, userId).catch(() => undefined);
        if (typeof existing.filename === 'string') {
          httpEngine.purgeArtifacts(existing.filename);
        }
      }
    }
    
    await downloadService.deleteDownload(id, userId);
  }

  /**
   * 文件代理网关逻辑
   */
  static async streamFile(id: number, userId: number, res: Response) {
    const download = await downloadService.getDownloadById(id, userId);
    if (download.status !== 'completed') {
      throw new AppError('NOT_FOUND', 404, '文件尚未下载完成');
    }

    const metadata = (download.metadata ?? {}) as TaskMetadata;
    const filename = download.filename;

    if (metadata.workerId) {
      // 分布式代理模式
      const worker = workerManager.getWorker(metadata.workerId);
      if (!worker) {
        throw new AppError('SERVICE_UNAVAILABLE', 503, `存储该文件的 Worker (${metadata.workerId}) 目前不在线`);
      }

      // 工业化 2.0: 更新最后访问时间，用于冷热数据分析
      void downloadService.updateDownloadMetadataInternal(id, {
        lastAccessedAt: new Date().toISOString()
      });

      const internalUrl = `http://${worker.ip}:${worker.port}/internal/stream/${encodeURIComponent(filename)}`;
      
      try {
        const response = await axios({
          method: 'get',
          url: internalUrl,
          responseType: 'stream',
          headers: {
            'X-Internal-Secret': process.env.INTERNAL_SECRET || 'default-secret'
          }
        });

        res.set(response.headers);
        (response.data as NodeJS.ReadableStream).pipe(res);
      } catch (err) {
        console.error(`[DownloadManager] Proxy failed for ${id}:`, err);
        throw new AppError('INTERNAL_ERROR', 500, '代理文件流失败');
      }
    } else {
      // 本地模式
      const root = httpEngine.downloadRoot();
      const filePath = join(root, filename);
      if (!existsSync(filePath)) {
        throw new AppError('NOT_FOUND', 404, '本地文件已丢失');
      }

      // 工业化 2.0: 更新最后访问时间，用于冷热数据分析
      void downloadService.updateDownloadMetadataInternal(id, {
        lastAccessedAt: new Date().toISOString()
      });

      res.download(filePath, filename);
    }
  }
}
