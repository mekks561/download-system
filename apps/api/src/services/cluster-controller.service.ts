import { spawn, ChildProcess } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { redis } from '../config/redis.js';
import { getInternalSecret } from '../config/internal-secret.js';
import { REDIS_CHANNELS } from '@dm/shared';
import { workerManager } from './worker-manager.service.js';

interface DockerContainerSummary {
  Id: string;
  Names: string[];
  Created: number;
  State: string;
  Labels: Record<string, string>;
}

interface DockerCreateResponse {
  Id: string;
  Warnings?: string[];
}

const MANAGED_LABEL = 'dm.managed-by=dm-api';
const AUTO_WORKER_PREFIX = 'worker-auto-';
const configuredWorkerPort = process.env.WORKER_INTERNAL_PORT;
if (configuredWorkerPort !== undefined && !/^\d+$/.test(configuredWorkerPort)) {
  throw new Error('WORKER_INTERNAL_PORT must be an integer between 1 and 65535');
}
const DOCKER_WORKER_PORT = Number(configuredWorkerPort ?? 5002);
if (!Number.isInteger(DOCKER_WORKER_PORT) || DOCKER_WORKER_PORT < 1 || DOCKER_WORKER_PORT > 65_535) {
  throw new Error('WORKER_INTERNAL_PORT must be an integer between 1 and 65535');
}
const MAX_AUTO_WORKERS = positiveInt(process.env.DM_WORKER_MAX_REPLICAS, 10);
const MAX_SCALE_UP_PER_ROUND = 3;
const MAX_SCALE_DOWN_PER_ROUND = 5;

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function dockerScalingEnabled(): boolean {
  return process.env.DM_DOCKER_SCALING === 'true';
}

let dockerModeLogged = false;

function logDockerModeOnce(): void {
  if (dockerModeLogged) return;
  dockerModeLogged = true;
  if (process.env.DM_DOCKER_HOST?.trim()) {
    console.log(
      `[ClusterController] 容器伸缩通过 Docker API 代理 ${process.env.DM_DOCKER_HOST}（api 不直接持有 docker.sock）`,
    );
  } else {
    console.warn(
      '[ClusterController] 容器伸缩直连 unix socket，等价于持有宿主机 root 权限；建议改用 DM_DOCKER_HOST 指向 docker-socket-proxy。',
    );
  }
}

function isDockerStatus(error: unknown, status: number): boolean {
  return error instanceof Error && error.message.includes(`返回 ${status}:`);
}

/** 只接受挂到固定容器路径的 bind，避免误配把任意宿主目录暴露进 worker。 */
function assertBindTarget(bind: string, expectedTarget: string): void {
  const parts = bind.split(':');
  if (parts.length < 2 || parts[0].trim() === '' || parts[1] !== expectedTarget) {
    throw new Error(`挂载配置必须是 <宿主路径>:${expectedTarget}，收到 ${bind}`);
  }
}

/** 通过 Docker Engine API 发起请求，兼容 unix socket 与 HTTP 代理，避免额外依赖 dockerode。 */
function dockerRequest<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json',
    ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
  };
  const dockerHost = process.env.DM_DOCKER_HOST?.trim();
  const target: http.RequestOptions = dockerHost
    ? (() => {
        const url = new URL(dockerHost);
        if (url.protocol !== 'http:') {
          throw new Error(`DM_DOCKER_HOST 仅支持 http://，收到 ${dockerHost}`);
        }
        return {
          hostname: url.hostname,
          port: url.port || 80,
          path: apiPath,
          method,
        };
      })()
    : {
        socketPath: process.env.DM_DOCKER_SOCKET || '/var/run/docker.sock',
        path: apiPath,
        method,
      };

  return new Promise<T>((resolve, reject) => {
    logDockerModeOnce();
    const request = http.request(
      {
        ...target,
        timeout: 15000,
        headers,
      },
      (response) => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          data += chunk;
        });
        response.on('end', () => {
          const status = response.statusCode ?? 0;
          if (status >= 200 && status < 300) {
            if (!data) {
              resolve(undefined as T);
              return;
            }
            try {
              resolve(JSON.parse(data) as T);
            } catch {
              resolve(undefined as T);
            }
            return;
          }
          reject(new Error(`Docker API ${method} ${apiPath} 返回 ${status}: ${data.slice(0, 500)}`));
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error('Docker API 请求超时')));
    request.on('error', reject);
    if (payload) {
      request.write(payload);
    }
    request.end();
  });
}

/**
 * 集群控制器：负责 Worker 节点的动态生命周期管理。
 * 生产环境通过 Docker Engine API 创建 / 回收 worker 容器；
 * 非生产环境且未启用容器伸缩时，保留 child_process 启停本地 Worker 的调试能力。
 */
export class ClusterControllerService {
  private static instance: ClusterControllerService;
  private managedWorkers: Map<string, ChildProcess> = new Map();
  private basePort = 5100;

  private constructor() {}

  static getInstance() {
    if (!this.instance) {
      this.instance = new ClusterControllerService();
    }
    return this.instance;
  }

  /** 启动一个新的 Worker 节点 */
  async scaleUp(): Promise<string | null> {
    if (dockerScalingEnabled()) {
      try {
        return await this.scaleUpDocker();
      } catch (error) {
        console.error('[ClusterController] Docker 扩容失败:', error);
        return null;
      }
    }
    if (process.env.NODE_ENV === 'production') {
      console.warn(
        '[ClusterController] 生产环境未启用 DM_DOCKER_SCALING，拒绝用本地进程扩容；请挂载 docker.sock 并开启容器级伸缩。',
      );
      return null;
    }
    return this.scaleUpLocal();
  }

  /** 停止指定的 Worker 节点 */
  async scaleDown(workerId?: string): Promise<boolean> {
    if (dockerScalingEnabled()) {
      try {
        return await this.scaleDownDocker(workerId);
      } catch (error) {
        console.error('[ClusterController] Docker 缩容失败:', error);
        return false;
      }
    }
    if (process.env.NODE_ENV === 'production') {
      console.warn(
        '[ClusterController] 生产环境未启用 DM_DOCKER_SCALING，拒绝用本地进程缩容；请挂载 docker.sock 并开启容器级伸缩。',
      );
      return false;
    }
    return this.scaleDownLocal(workerId);
  }

  /**
   * 按期望副本数收敛：只处理与当前注册数的差值，单轮扩容最多 3 个、缩容最多 5 个。
   * 返回本轮实际创建 / 回收的数量，供 AutoScaler 记录自治日志。
   */
  async reconcile(
    desiredTotal: number,
    currentRegistered: number,
  ): Promise<{ up: number; down: number }> {
    const result = { up: 0, down: 0 };
    if (!Number.isFinite(desiredTotal) || !Number.isFinite(currentRegistered)) {
      return result;
    }
    if (dockerScalingEnabled()) {
      try {
        await this.reapOrphanedContainers();
      } catch (error) {
        console.warn('[ClusterController] 清理失效 Worker 容器失败:', error);
      }
    }
    const diff = Math.trunc(desiredTotal) - Math.trunc(currentRegistered);
    if (diff > 0) {
      const rounds = Math.min(diff, MAX_SCALE_UP_PER_ROUND);
      for (let i = 0; i < rounds; i += 1) {
        const workerId = await this.scaleUp();
        if (workerId) {
          result.up += 1;
        }
      }
    } else if (diff < 0) {
      const rounds = Math.min(-diff, MAX_SCALE_DOWN_PER_ROUND);
      for (let i = 0; i < rounds; i += 1) {
        if (await this.scaleDown()) {
          result.down += 1;
        }
      }
    }
    return result;
  }

  getManagedWorkerCount() {
    return this.managedWorkers.size;
  }

  /** 是否启用容器级伸缩（供 AutoScaler 判断是否需要回收遗留容器）。 */
  isContainerScalingEnabled() {
    return dockerScalingEnabled();
  }

  /** 关闭自动模式时回收空闲的自动 Worker，忙碌节点保留到任务结束。 */
  async reclaimIdleAutoWorkers(limit = MAX_SCALE_DOWN_PER_ROUND): Promise<number> {
    if (!dockerScalingEnabled()) {
      return 0;
    }
    let removed = 0;
    for (let i = 0; i < limit; i += 1) {
      if (!(await this.scaleDown())) {
        break;
      }
      removed += 1;
    }
    return removed;
  }

  private scaleUpLocal(): string {
    const workerId = `${AUTO_WORKER_PREFIX}${Math.random().toString(36).substring(7)}`;
    const port = this.basePort + this.managedWorkers.size;

    console.log(`[ClusterController] 正在扩容新节点: ${workerId} (Port: ${port})`);

    const workerProcess = spawn('pnpm', ['--filter', 'worker', 'start'], {
      cwd: path.resolve(process.cwd(), '../..'), // Monorepo 根目录
      env: {
        ...process.env,
        PORT: port.toString(),
        WORKER_ID: workerId,
        INTERNAL_SECRET: getInternalSecret(),
        REDIS_URL: process.env.REDIS_URL || 'redis://localhost:6379',
      },
      stdio: 'inherit',
      shell: true,
    });

    this.managedWorkers.set(workerId, workerProcess);

    workerProcess.on('exit', (code) => {
      console.log(`[ClusterController] Worker ${workerId} 已退出，代码: ${code}`);
      this.managedWorkers.delete(workerId);
    });

    return workerId;
  }

  private async scaleDownLocal(workerId?: string): Promise<boolean> {
    let targetId = workerId;

    // 如果未指定，选择最近启动的一个自动扩展节点
    if (!targetId) {
      const autoWorkers = Array.from(this.managedWorkers.keys()).filter((id) =>
        id.startsWith(AUTO_WORKER_PREFIX),
      );
      if (autoWorkers.length === 0) return false;
      targetId = autoWorkers[autoWorkers.length - 1];
    }

    const workerProcess = this.managedWorkers.get(targetId);
    if (!workerProcess) {
      // 如果不是由 Controller 直接管理的，尝试发送 Redis 指令通知其优雅停机
      console.log(`[ClusterController] 发送优雅停机指令给外部 Worker: ${targetId}`);
      await redis.publish(`${REDIS_CHANNELS.TASKS_DISPATCH}:${targetId}`, JSON.stringify({
        type: 'SHUTDOWN',
        graceful: true,
      }));
      return true;
    }

    console.log(`[ClusterController] 正在缩容节点: ${targetId}`);
    workerProcess.kill('SIGTERM');
    return true;
  }

  private async scaleUpDocker(): Promise<string | null> {
    const containers = await this.listAutoContainers();
    const runningCount = containers.filter((container) => container.State === 'running').length;
    if (runningCount >= MAX_AUTO_WORKERS) {
      console.warn(`[ClusterController] 自动 Worker 已达上限 ${MAX_AUTO_WORKERS}，跳过扩容`);
      return null;
    }

    const { binds, mounts } = this.workerMounts();
    const workerId = `${AUTO_WORKER_PREFIX}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const name = `dm-${workerId}`;

    const created = await dockerRequest<DockerCreateResponse>(
      'POST',
      `/containers/create?name=${encodeURIComponent(name)}`,
      {
        Image: process.env.DM_WORKER_IMAGE || 'dm-worker:latest',
        Env: this.buildWorkerEnv(workerId),
        Labels: {
          'dm.managed-by': 'dm-api',
          'dm.role': 'worker',
          'dm.worker-id': workerId,
        },
        ExposedPorts: { [`${DOCKER_WORKER_PORT}/tcp`]: {} },
        HostConfig: {
          Binds: binds,
          Mounts: mounts,
          RestartPolicy: { Name: 'unless-stopped' },
          NetworkMode: process.env.DM_WORKER_NETWORK || 'download-manager_dm-net',
        },
      },
    );

    try {
      await dockerRequest<void>('POST', `/containers/${created.Id}/start`);
    } catch (error) {
      await dockerRequest<void>('DELETE', `/containers/${created.Id}?force=1`).catch(() => undefined);
      throw error;
    }

    console.log(`[ClusterController] 已创建 Worker 容器: ${name} (${workerId})`);
    return workerId;
  }

  private async scaleDownDocker(workerId?: string): Promise<boolean> {
    const containers = (await this.listAutoContainers()).sort((a, b) => b.Created - a.Created);
    const running = containers.filter((container) => container.State === 'running');
    const pool = running.length > 0 ? running : containers;
    let target: DockerContainerSummary | undefined;

    if (workerId) {
      target = pool.find((container) => container.Labels['dm.worker-id'] === workerId);
    } else {
      // 只回收没有活跃任务的节点；心跳缺失的僵尸容器可以直接回收。
      target = pool.find((container) => {
        const id = container.Labels['dm.worker-id'];
        const worker = id ? workerManager.getWorker(id) : undefined;
        return !worker || worker.activeTasks === 0;
      });
    }

    if (!target) {
      console.log('[ClusterController] 没有可回收的空闲自动 Worker 容器');
      return false;
    }

    const targetId = target.Labels['dm.worker-id'] ?? target.Id;
    console.log(`[ClusterController] 正在回收 Worker 容器: ${targetId}`);
    try {
      await dockerRequest<void>('POST', `/containers/${target.Id}/stop?t=30`);
    } catch (error) {
      // 304 表示容器已经停止，继续删除即可。
      if (!isDockerStatus(error, 304)) {
        throw error;
      }
    }
    await dockerRequest<void>('DELETE', `/containers/${target.Id}?force=1`);
    return true;
  }

  private listAutoContainers(): Promise<DockerContainerSummary[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [MANAGED_LABEL] }));
    return dockerRequest<DockerContainerSummary[]>('GET', `/containers/json?all=1&filters=${filters}`);
  }

  /**
   * 归属靠标签而不是内存：api 重启后按 dm.managed-by=dm-api 重新接管。
   * 每次收敛前清理已退出 / 长期停留在 created 的残留容器，避免占位与磁盘泄漏。
   */
  private async reapOrphanedContainers(): Promise<number> {
    const containers = await this.listAutoContainers();
    const now = Math.floor(Date.now() / 1000);
    let removed = 0;
    for (const container of containers) {
      const age = now - container.Created;
      const isExited = container.State === 'exited' || container.State === 'dead';
      const isStaleCreated = container.State === 'created' && age > 120;
      if (!isExited && !isStaleCreated) {
        continue;
      }
      const workerId = container.Labels['dm.worker-id'] ?? container.Id;
      try {
        await dockerRequest<void>('DELETE', `/containers/${container.Id}?force=1`);
        removed += 1;
        console.log(`[ClusterController] 已清理残留 Worker 容器: ${workerId} (${container.State})`);
      } catch (error) {
        console.warn(`[ClusterController] 清理残留 Worker 容器 ${workerId} 失败:`, error);
      }
    }
    if (containers.length > 0) {
      console.log(
        `[ClusterController] 接管 ${containers.length} 个受管 Worker 容器（本轮清理 ${removed} 个）`,
      );
    }
    return removed;
  }

  /**
   * 下载目录与插件目录的挂载策略：
   * - 下载目录：宿主绝对路径 bind，或已存在的命名卷（api 也需挂同一卷以便浏览/落盘）。
   * - 插件目录：默认不挂载，容器内可写目录 + worker_online 时 Master 推送插件；
   *   如需跨重建缓存可显式绑定宿主目录或命名卷。
   */
  private workerMounts(): {
    binds: string[];
    mounts: Array<{ Type: 'volume'; Source: string; Target: string }>;
  } {
    const binds: string[] = [];
    const mounts: Array<{ Type: 'volume'; Source: string; Target: string }> = [];

    const downloadBind = process.env.DM_WORKER_DOWNLOAD_BIND?.trim();
    const downloadVolume = process.env.DM_WORKER_DOWNLOAD_VOLUME?.trim();
    if (downloadBind && downloadVolume) {
      throw new Error('DM_WORKER_DOWNLOAD_BIND 与 DM_WORKER_DOWNLOAD_VOLUME 只能配置一个');
    }
    if (downloadBind) {
      assertBindTarget(downloadBind, '/app/data/downloads');
      binds.push(downloadBind);
    } else if (downloadVolume) {
      mounts.push({ Type: 'volume', Source: downloadVolume, Target: '/app/data/downloads' });
    } else {
      throw new Error(
        '下载目录未配置：请设置 DM_WORKER_DOWNLOAD_BIND=<宿主绝对路径>:/app/data/downloads，或 DM_WORKER_DOWNLOAD_VOLUME=<命名卷>',
      );
    }

    const pluginsBind = process.env.DM_WORKER_PLUGINS_BIND?.trim();
    const pluginsVolume = process.env.DM_WORKER_PLUGINS_VOLUME?.trim();
    if (pluginsBind && pluginsVolume) {
      throw new Error('DM_WORKER_PLUGINS_BIND 与 DM_WORKER_PLUGINS_VOLUME 只能配置一个');
    }
    if (pluginsBind) {
      assertBindTarget(pluginsBind, '/app/data/plugins');
      binds.push(pluginsBind);
    } else if (pluginsVolume) {
      mounts.push({ Type: 'volume', Source: pluginsVolume, Target: '/app/data/plugins' });
    }

    return { binds, mounts };
  }

  private buildWorkerEnv(workerId: string): string[] {
    const passthrough = [
      'NODE_ENV',
      'REDIS_HOST',
      'REDIS_PORT',
      'REDIS_PASSWORD',
      'REDIS_URL',
      'INTERNAL_SECRET',
      'MASTER_URL',
      'DM_DOWNLOAD_ROOT',
      'PLUGINS_DIR',
      'REGION',
    ];
    const env = new Map<string, string>();
    for (const key of passthrough) {
      const value = process.env[key];
      if (value) {
        env.set(key, value);
      }
    }
    env.set('INTERNAL_PORT', String(DOCKER_WORKER_PORT));
    env.set('WORKER_ID', workerId);
    // 始终显式下发同一份内部密钥，避免 api 用开发临时值时 worker（NODE_ENV=production）无法启动。
    env.set('INTERNAL_SECRET', getInternalSecret());
    if (!env.has('DM_DOWNLOAD_ROOT')) {
      env.set('DM_DOWNLOAD_ROOT', '/app/data/downloads');
    }
    if (!env.has('PLUGINS_DIR')) {
      env.set('PLUGINS_DIR', '/app/data/plugins');
    }
    return Array.from(env, ([key, value]) => `${key}=${value}`);
  }
}

export const clusterController = ClusterControllerService.getInstance();
