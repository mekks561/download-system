import { workerManager } from './worker-manager.service.js';
import * as downloadService from './download.service.js';
import { redis } from '../config/redis.js';
import { REDIS_CHANNELS, type WorkerHeartbeat } from '@dm/shared';
import { prisma } from '../config/prisma.js';

/** 高水位：已用超过 85% 视为需要迁出 */
const HIGH_WATER = 0.85;
/** 低水位：已用低于 40% 视为可接收迁移 */
const LOW_WATER = 0.4;

/**
 * 根据 worker 心跳上报的磁盘数据计算已用比例。
 * 心跳约定（apps/worker/src/services/heartbeat.service.ts）：
 * - diskUsage.total / available 均为字节，来自 diskusage.check(process.cwd())
 * - 每 WORKER_TTL / 2（默认 15 秒）刷新一次，Redis presence TTL 30 秒
 * - 缺失、非数字或 total <= 0 时返回 null，调用方应将该节点排除在均衡之外
 */
export function diskUsageRatio(usage: { total?: number; available?: number } | undefined): number | null {
  const total = Number(usage?.total);
  const available = Number(usage?.available);
  if (!Number.isFinite(total) || total <= 0) return null;
  if (!Number.isFinite(available) || available < 0) return null;
  return Math.min(Math.max((total - available) / total, 0), 1);
}

interface MigrationBatchResult {
  count: number;
  bytes: number;
}

/**
 * 跨节点存储均衡引擎 (Industrialization 2.0)
 * 负责在节点间自动平衡存储水位，防止单点溢出
 *
 * 水位使用 worker 心跳上报的真实 total/available；
 * 只有目标节点剩余空间足够时才下发 MIGRATE_IN。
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
        const ratio = diskUsageRatio(w.diskUsage);
        return ratio !== null && ratio > HIGH_WATER;
      });

      // 2. 识别低水位节点 (< 40% 占用)，优先使用剩余空间最大的
      const underloaded = workers
        .filter(w => {
          const ratio = diskUsageRatio(w.diskUsage);
          return ratio !== null && ratio < LOW_WATER;
        })
        .sort((a, b) => b.diskUsage.available - a.diskUsage.available);

      if (overloaded.length === 0 || underloaded.length === 0) return 0;

      // 目标剩余空间预算：本轮每下发一个迁移任务就扣减对应文件大小，
      // 避免同一轮把多个大文件塞给同一个目标节点。
      const remaining = new Map(underloaded.map(w => [w.workerId, w.diskUsage.available]));

      for (const source of overloaded) {
        const target = underloaded.find(
          w => w.workerId !== source.workerId && (remaining.get(w.workerId) ?? 0) > 0
        );
        if (!target) continue;

        const budget = remaining.get(target.workerId) ?? 0;
        const result = await this.migrateHotFiles(source, target, budget);
        remaining.set(target.workerId, budget - result.bytes);
        migrationCount += result.count;
      }
    } finally {
      this.isBalancing = false;
    }
    return migrationCount;
  }

  /** 将大文件从源节点迁移到目标节点 */
  private async migrateHotFiles(
    source: WorkerHeartbeat,
    target: WorkerHeartbeat,
    availableBytes: number
  ): Promise<MigrationBatchResult> {
    // 目标节点可能在检查与下发之间掉线：拿不到注册信息就不下发
    const targetWorker = workerManager.getWorker(target.workerId);
    if (!targetWorker) return { count: 0, bytes: 0 };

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
        return metadata.workerId === source.workerId
          && metadata.status !== 'archived'
          && typeof metadata.migratingTo !== 'string';
      })
      .slice(0, 3);

    let count = 0;
    let bytes = 0;
    for (const task of tasks) {
      const size = Number(task.totalBytes);
      // 目标剩余空间不足：跳过该文件，继续看更小的候选
      if (!Number.isFinite(size) || size > availableBytes) continue;

      console.log(`[StorageBalancer] 正在执行跨节点迁移: ${task.filename} (${source.workerId} -> ${target.workerId})`);

      // 先登记迁移中状态，避免下一轮均衡重复下发同一个文件
      try {
        await downloadService.updateDownloadMetadataInternal(task.id, {
          migratingTo: target.workerId,
          migratingFrom: source.workerId,
          migrationStartedAt: new Date().toISOString()
        });
      } catch (err) {
        console.warn(`[StorageBalancer] 无法登记迁移状态，跳过 ${task.filename}:`, err);
        continue;
      }

      try {
        // 触发跨节点迁移指令：源地址使用 worker 已有的内部流接口
        await redis.publish(`${REDIS_CHANNELS.TASKS_DISPATCH}:${target.workerId}`, JSON.stringify({
          type: 'MIGRATE_IN',
          taskId: task.id,
          filename: task.filename,
          sourceWorkerId: source.workerId,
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

      availableBytes -= size;
      bytes += size;
      count++;
    }
    return { count, bytes };
  }
}

export const storageBalancer = StorageBalancerService.getInstance();
