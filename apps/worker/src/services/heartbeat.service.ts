import { Redis } from 'ioredis';
import os from 'os';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import diskusage from 'diskusage';
import { WorkerHeartbeat, REDIS_CHANNELS, WORKER_TTL } from '@dm/shared';
import { TaskService } from './task.service.js';

/**
 * 选择磁盘容量采样路径：
 * - DM_DOWNLOAD_ROOT 已配置且是存在的目录 -> 采样下载挂载点
 * - 变量缺失或目录不存在/不可访问 -> 回退到当前工作目录（原有行为）
 *
 * 只在回退原因变化时由调用方打日志，避免每 15 秒刷屏。
 */
export function resolveDiskCheckPath(
  configuredRoot: string | undefined,
  cwd: string
): { path: string; fallbackReason: string | null } {
  const configured = configuredRoot?.trim();
  if (!configured) {
    return { path: cwd, fallbackReason: 'DM_DOWNLOAD_ROOT 未配置' };
  }

  const resolvedRoot = resolve(cwd, configured);
  try {
    if (existsSync(resolvedRoot) && statSync(resolvedRoot).isDirectory()) {
      return { path: resolvedRoot, fallbackReason: null };
    }
  } catch {
    // 权限等原因无法 stat：按目录不可用处理
  }
  return { path: cwd, fallbackReason: `DM_DOWNLOAD_ROOT 目录不可用: ${resolvedRoot}` };
}

export class HeartbeatService {
  private redis: Redis;
  private workerId: string;
  private taskService: TaskService;
  private interval: NodeJS.Timeout | null = null;
  private lastDiskPathWarning: string | null = null;

  constructor(redis: Redis, workerId: string, taskService: TaskService) {
    this.redis = redis;
    this.workerId = workerId;
    this.taskService = taskService;
  }

  async start() {
    console.log(`[Heartbeat] Starting for worker: ${this.workerId}`);
    
    // Initial heartbeat
    await this.sendHeartbeat();

    // 发送恢复请求：告知 Master 本节点已启动，请重新同步未完成任务
    try {
      await this.redis.publish(REDIS_CHANNELS.TASKS_RECOVERY, JSON.stringify({
        workerId: this.workerId,
        timestamp: new Date().toISOString()
      }));
      console.log(`[Heartbeat] Sent recovery request for ${this.workerId}`);
    } catch (err) {
      console.warn(`[Heartbeat] 无法发送恢复请求 (Redis 可能未就绪):`, err);
    }

    // Set interval for periodic heartbeat
    this.interval = setInterval(() => {
      this.sendHeartbeat().catch(err => {
        console.error('[Heartbeat] Error sending heartbeat:', err);
      });
    }, (WORKER_TTL / 2) * 1000); // Send every 15 seconds if TTL is 30
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  private async sendHeartbeat() {
    try {
      // 下载文件实际落在 DM_DOWNLOAD_ROOT；均衡器读的是这里上报的容量
      const { path: diskPath, fallbackReason } = resolveDiskCheckPath(
        process.env.DM_DOWNLOAD_ROOT,
        process.cwd()
      );
      if (fallbackReason) {
        if (this.lastDiskPathWarning !== fallbackReason) {
          console.warn(`[Heartbeat] ${fallbackReason}，回退到当前工作目录采样: ${diskPath}`);
          this.lastDiskPathWarning = fallbackReason;
        }
      } else {
        this.lastDiskPathWarning = null;
      }

      const disk = await diskusage.check(diskPath);
      
      // 获取本机 IP
      const networkInterfaces = os.networkInterfaces();
      let ip = 'localhost';
      for (const interfaceName in networkInterfaces) {
        const interfaces = networkInterfaces[interfaceName];
        if (interfaces) {
          for (const iface of interfaces) {
            if (iface.family === 'IPv4' && !iface.internal) {
              ip = iface.address;
              break;
            }
          }
        }
        if (ip !== 'localhost') break;
      }

      const heartbeat: WorkerHeartbeat = {
        workerId: this.workerId,
        status: 'online',
        region: process.env.REGION || 'default', // 读取环境变量，默认为 default
        ip,
        port: parseInt(process.env.INTERNAL_PORT || '5002', 10),
        cpuUsage: os.loadavg()[0],
        memoryUsage: {
          total: os.totalmem(),
          free: os.freemem(),
        },
        diskUsage: {
          total: disk.total,
          available: disk.available,
      },
      activeTasks: this.taskService.getActiveTaskCount(),
      timestamp: new Date().toISOString(),
    };

      // Store in Redis with TTL for presence detection
      await this.redis.set(
        `worker:presence:${this.workerId}`,
        JSON.stringify(heartbeat),
        'EX',
        WORKER_TTL
      );

      // Also publish to channel for real-time monitoring
      await this.redis.publish(REDIS_CHANNELS.WORKER_HEARTBEAT, JSON.stringify(heartbeat));
      
      console.debug(`[Heartbeat] Sent for ${this.workerId}`);
    } catch (error) {
      console.error('[Heartbeat] Failed to gather system stats:', error);
    }
  }
}
