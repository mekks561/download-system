import { workerManager } from './worker-manager.service.js';
import * as downloadService from './download.service.js';
import { redis } from '../config/redis.js';
import { REDIS_CHANNELS } from '@dm/shared';
import { prisma } from '../config/prisma.js';

/**
 * 跨节点存储均衡引擎 (Industrialization 2.0)
 * 负责在节点间自动平衡存储水位，防止单点溢出
 *
 * 说明：水位容量仍沿用历史上的模拟总空间算法，本次只把迁移下发与执行链路做真实。
 */
export class StorageBalancerService {
  private static instance: StorageBalancerService;
  private isBalancing = false;

  private constructor() {}

  static getInstance(): StorageBalancerService {
    if (!this.instance) {
      this.instance = new StorageBalancerService();
    }
    return this.instance;
  }

  /** 执行全局均衡检查 */
  async runBalancingCheck(): Promise<number> {
    if (this.isBalancing) return 0;
    this.isBalancing = true;
    let migrationCount = 0;

    try {
      const workers = workerManager.getAvailableWorkers();
      if (workers.length < 2) return 0;

      // 1. 识别高水位节点 (> 85% 占用)
      const overloaded = workers.filter(w => {
        const total = w.diskUsage.available + 1024 * 1024 * 1024 * 10; // 模拟总空间
        const used = total - w.diskUsage.available;
        return (used / total) > 0.85;
      });

      // 2. 识别低水位节点 (< 40% 占用)
      const underloaded = workers.filter(w => {
        const total = w.diskUsage.available + 1024 * 1024 * 1024 * 10;
        const used = total - w.diskUsage.available;
        return (used / total) < 0.4;
      }).sort((a, b) => b.diskUsage.available - a.diskUsage.available);

      if (overloaded.length > 0 && underloaded.length > 0) {
        for (const source of overloaded) {
          const target = underloaded[0];
          migrationCount += await this.migrateHotFiles(source.workerId, target.workerId);
        }
      }
    } finally {
      this.isBalancing = false;
    }
    return migrationCount;
  }

  /** 将大文件从源节点迁移到目标节点 */
  private async migrateHotFiles(sourceId: string, targetId: string): Promise<number> {
    const source = workerManager.getWorker(sourceId);
    if (!source) return 0;

    // 查找源节点上最大的 3 个已完成任务
    // MariaDB 不支持 Prisma 的 Json path 数组过滤：多拉一些候选再在内存过滤
    const candidates = await prisma.download.findMany({
      where: { status: 'completed' },
      orderBy: { totalBytes: 'desc' },
      take: 100
    });
    const tasks = candidates
      .filter(t => {
        const metadata = (t.metadata as Record<string, unknown> | null) ?? {};
        return metadata.workerId === sourceId
          && metadata.status !== 'archived'
          && typeof metadata.migratingTo !== 'string';
      })
      .slice(0, 3);

    let count = 0;
    for (const task of tasks) {
      console.log(`[StorageBalancer] 正在执行跨节点迁移: ${task.filename} (${sourceId} -> ${targetId})`);

      // 先登记迁移中状态，避免下一轮均衡重复下发同一个文件
      try {
        await downloadService.updateDownloadMetadataInternal(task.id, {
          migratingTo: targetId,
          migratingFrom: sourceId,
          migrationStartedAt: new Date().toISOString()
        });
      } catch (err) {
        console.warn(`[StorageBalancer] 无法登记迁移状态，跳过 ${task.filename}:`, err);
        continue;
      }

      try {
        // 触发跨节点迁移指令：源地址使用 worker 已有的内部流接口
        await redis.publish(`${REDIS_CHANNELS.TASKS_DISPATCH}:${targetId}`, JSON.stringify({
          type: 'MIGRATE_IN',
          taskId: task.id,
          filename: task.filename,
          sourceWorkerId: sourceId,
          sourceUrl: `http://${source.ip}:${source.port}/internal/stream/${encodeURIComponent(task.filename)}`
        }));
      } catch (err) {
        console.warn('[StorageBalancer] 无法发送迁移指令到 Redis:', err);
        await downloadService.updateDownloadMetadataInternal(task.id, {
          migratingTo: null,
          migratingFrom: null
        }).catch(() => undefined);
        continue;
      }

      count++;
    }
    return count;
  }
}

export const storageBalancer = StorageBalancerService.getInstance();
