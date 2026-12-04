/**
 * 服务端下载引擎。
 *
 * 设计要点
 * --------
 * - Node 原生 `fetch`（undici）流式拉取，边下边写盘，不把整个文件读进内存。
 * - 落盘位置受 `DM_DOWNLOAD_ROOT` 约束（与 /api/fs 目录浏览共用同一个根）。
 * - 先写 `.<name>.part`，完成后再 rename 成正式文件名；重名自动加 " (n)" 后缀。
 * - 断点续传：暂停/中断时保留 .part，并把已下字节数写入 `resume_position`；
 *   恢复时带 `Range: bytes=<n>-`；上游不支持断点（返回 200 而非 206）则从头重下。
 * - 进度节流写库（时间 + 字节双阈值），避免高速下载把 MySQL 打满。
 * - 引擎对象保存在进程内存，Redis 租约防止不同 API 重复启动同一任务，
 *   控制请求转发给租约所有者；重启恢复只处理没有租约的本地任务。
 */
import { existsSync, statSync, unlinkSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { HttpEngine } from '@dm/engine';
import type { EngineEvents } from '@dm/engine';
import { prisma } from '../config/prisma.js';
import { AppError } from '../utils/errors.js';
import { recordDownloadActivity } from './activity.service.js';
import { emitDownloadProgress, emitDownloadComplete, emitDownloadFailed } from '../config/socket.js';
import { getSettings } from './settings.service.js';
import { pluginHost } from '../config/plugin-host.js';
import { processDownloadAi } from './ai-processing.service.js';
import { registerDownloadFile } from './file.service.js';
import {
  claimLocalEngine,
  controlLocalEngine,
  getLocalEngineOwner,
  localEngineInstanceId,
  registerLocalEngine,
  releaseLocalEngine,
  renewLocalEngine,
  unregisterLocalEngine,
} from './local-engine-coordinator.js';

/** 下载根目录（与 /api/fs 的目录浏览保持一致） */
export function downloadRoot(): string {
  const configured = process.env.DM_DOWNLOAD_ROOT?.trim();
  return resolve(configured && configured.length > 0 ? configured : join(process.cwd(), 'downloads'));
}

const engines = new Map<number, HttpEngine>();
const ownershipRenewals = new Map<number, NodeJS.Timeout>();
const starts = new Map<number, Promise<void>>();

async function releaseEngineRuntime(taskId: number): Promise<void> {
  const renewal = ownershipRenewals.get(taskId);
  if (renewal) clearInterval(renewal);
  ownershipRenewals.delete(taskId);
  await releaseLocalEngine(taskId).catch((err: unknown) => {
    console.warn(`[download-engine] 释放任务 ${taskId} 所有权失败:`, err);
  });
  engines.delete(taskId);
  unregisterLocalEngine(taskId);
}

function sanitizeFilename(raw: string): string {
  const base = basename(raw).replace(/\p{Cc}/gu, '').trim();
  return (base.length > 0 ? base : 'download').slice(0, 200);
}

function partPathFor(root: string, filename: string): string {
  return join(root, `.${sanitizeFilename(filename)}.part`);
}

function safeUnlink(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // ignore
  }
}

async function loadOwned(id: number, userId: number) {
  const row = await prisma.download.findFirst({ where: { id, userId } });
  if (!row) throw new AppError('NOT_FOUND', 404, '下载记录不存在');
  return row;
}

/** 启动 / 恢复下载（幂等：已在跑则直接返回） */
export async function start(id: number, userId: number): Promise<void> {
  await loadOwned(id, userId);
  const existing = starts.get(id);
  if (existing) return existing;
  const operation = startOnce(id, userId);
  starts.set(id, operation);
  try {
    await operation;
  } finally {
    starts.delete(id);
  }
}

async function startOnce(id: number, userId: number): Promise<void> {
  const row = await loadOwned(id, userId);
  if (row.status === 'completed') throw new AppError('CONFLICT', 409, '任务已完成，无法重新开始');
  if (engines.has(id)) return;

  const ownerId = await claimLocalEngine(id);
  if (ownerId !== localEngineInstanceId) {
    try {
      await controlLocalEngine(ownerId, id, 'start', userId);
      return;
    } catch (err) {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        503,
        `下载任务由另一 API 实例持有，但暂时无法联系该实例：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  try {
    await startOwned(id, userId);
  } catch (err) {
    await releaseEngineRuntime(id);
    throw err;
  }
}

/** 仅由取得 Redis 所有权租约的 API 实例运行引擎对象。 */
async function startOwned(id: number, userId: number): Promise<void> {
  const row = await loadOwned(id, userId);
  if (row.status === 'completed') throw new AppError('CONFLICT', 409, '任务已完成，无法重新开始');
  if (engines.has(id)) return;

  const root = downloadRoot();
  const settings = await getSettings();
  const partPath = partPathFor(root, row.filename);
  let resumeAt = 0;
  if (existsSync(partPath)) {
    resumeAt = Number(statSync(partPath).size);
  }

  const engine = new HttpEngine(root);
  engines.set(id, engine);
  registerLocalEngine(id, async (action, remoteUserId) => {
    if (action !== 'forceCancel') {
      if (remoteUserId === undefined) throw new Error('远端控制请求缺少用户 ID');
      await loadOwned(id, remoteUserId);
    }
    if (action === 'start') {
      if (remoteUserId === undefined) throw new Error('远端启动请求缺少用户 ID');
      await startOwned(id, remoteUserId);
      return;
    }
    const active = engines.get(id);
    if (!active) throw new Error('本 API 实例已不再持有该下载引擎');
    if (action === 'pause') await active.pause();
    else await active.cancel();
  });
  const renewal = setInterval(() => {
    void renewLocalEngine(id).then((renewed) => {
      if (renewed) return;
      const active = engines.get(id);
      if (active) void active.pause().catch((err: unknown) => {
        console.error(`[download-engine] 任务 ${id} 失去租约后暂停失败:`, err);
      });
    }).catch((err: unknown) => {
      console.error(`[download-engine] 任务 ${id} 租约续期失败，暂停本地引擎:`, err);
      const active = engines.get(id);
      if (active) void active.pause().catch(() => undefined);
    });
  }, 15_000);
  renewal.unref();
  ownershipRenewals.set(id, renewal);

  const globalSpeedLimit = settings.speedLimitKBps * 1024;
  const activeHttpJobs = Array.from(engines.keys()).length;
  const limitPerJob = globalSpeedLimit > 0 
    ? Math.max(1024, Math.floor(globalSpeedLimit / Math.max(1, activeHttpJobs)))
    : 0;

  engine.on('progress', (p) => {
    const progress = p.totalBytes > 0 ? Math.round((p.downloadedBytes / p.totalBytes) * 10000) / 100 : 0;
    emitDownloadProgress(userId, id, progress, 'downloading', p.speed);
    void prisma.download.update({
      where: { id },
      data: {
        progress,
        downloadedBytes: BigInt(p.downloadedBytes),
        totalBytes: BigInt(p.totalBytes),
        speed: BigInt(p.speed),
      },
    }).catch(() => undefined);
  });

  const handleComplete = async (c: EngineEvents['complete'][0]) => {
    // 引擎重名改名的最终结果以落盘路径 basename 为准，保证记录与磁盘一致
    const actualFilename = c.path ? basename(c.path) : c.filename;
    emitDownloadComplete(userId, id, actualFilename);
    void pluginHost.broadcast('DOWNLOAD_COMPLETE', {
      taskId: id.toString(),
      url: row.url,
      filename: actualFilename,
      userId,
      path: c.path,
    });

    await prisma.download.update({
      where: { id },
      data: {
        status: 'completed',
        progress: 100,
        // 重名时引擎会自动改名，记录必须跟随真实落盘名
        filename: actualFilename,
        downloadedBytes: BigInt(c.size),
        totalBytes: BigInt(c.size),
        speed: BigInt(0),
        resumePosition: BigInt(0),
        completedAt: new Date(),
      },
    });

    await recordDownloadActivity({
      userId,
      filename: actualFilename,
      status: 'completed',
      size: c.size,
    });

    // 完成即登记 files 行（幂等）；失败只记录，不影响下载状态
    await registerDownloadFile({
      userId,
      downloadId: id,
      filename: actualFilename,
      size: BigInt(Math.max(0, c.size)),
    }).catch((err: unknown) => {
      console.error(`[DownloadEngine] 登记 files 行失败 task=${id}:`, err);
    });

    // 触发异步 AI 处理
    void processDownloadAi(id);

  };

  const handleError = async (err: EngineEvents['error'][0]) => {
    const message = typeof err === 'string' ? err : err.message;
    emitDownloadFailed(userId, id, message);
    await prisma.download.update({
      where: { id },
      data: { status: 'error', speed: BigInt(0) },
    });
    await recordDownloadActivity({
      userId,
      filename: row.filename,
      status: 'error',
      url: row.url,
    });
  };

  const handlePaused = async (p: EngineEvents['paused'][0]) => {
    await prisma.download.update({
      where: { id },
      data: {
        status: 'paused',
        speed: BigInt(0),
        resumePosition: BigInt(p.downloadedBytes),
        downloadedBytes: BigInt(p.downloadedBytes),
      },
    });
  };

  const handleCancelled = async () => {
    await prisma.download.update({
      where: { id },
      data: { status: 'cancelled', speed: BigInt(0) },
    });
  };

  let finishing: Promise<void> | undefined;
  const finish = (work: () => Promise<void>): Promise<void> => {
    finishing ??= work().finally(() => releaseEngineRuntime(id)).catch((err: unknown) => {
      console.error(`[download-engine] 任务 ${id} 结束状态保存失败:`, err);
    });
    return finishing;
  };
  engine.on('complete', (c) => { void finish(() => handleComplete(c)); });
  engine.on('error', (err) => { void finish(() => handleError(err)); });
  engine.on('paused', (p) => { void finish(() => handlePaused(p)); });
  engine.on('cancelled', () => { void finish(handleCancelled); });

  await prisma.download.update({
    where: { id },
    data: { status: 'downloading', speed: BigInt(0), resumePosition: BigInt(resumeAt) },
  });

  void engine.start({
    id,
    url: row.url,
    filename: row.filename,
    resumeFrom: resumeAt,
    speedLimit: limitPerJob
  }).catch((err: unknown) => finish(() => handleError(err instanceof Error ? err : new Error(String(err)))));
}

/** 暂停：中断拉流并保留 .part，供续传 */
export async function pause(id: number, userId: number): Promise<void> {
  const row = await loadOwned(id, userId);
  const ownerId = await getLocalEngineOwner(id);
  if (ownerId && ownerId !== localEngineInstanceId) {
    try {
      await controlLocalEngine(ownerId, id, 'pause', userId);
      return;
    } catch (err) {
      throw new AppError('SERVICE_UNAVAILABLE', 503, `无法联系下载引擎所有者：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const engine = engines.get(id);
  if (ownerId && !engine) throw new AppError('SERVICE_UNAVAILABLE', 503, '本地下载引擎正在恢复，请稍后重试');
  if (engine) {
    await engine.pause();
    return;
  }
  await prisma.download.update({
    where: { id },
    data: { status: 'paused', speed: BigInt(0), resumePosition: row.downloadedBytes },
  });
}

/** 取消：中断并删除半成品 .part */
export async function cancel(id: number, userId: number): Promise<void> {
  await loadOwned(id, userId);
  const ownerId = await getLocalEngineOwner(id);
  if (ownerId && ownerId !== localEngineInstanceId) {
    try {
      await controlLocalEngine(ownerId, id, 'cancel', userId);
      return;
    } catch (err) {
      throw new AppError('SERVICE_UNAVAILABLE', 503, `无法联系下载引擎所有者：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const engine = engines.get(id);
  if (ownerId && !engine) throw new AppError('SERVICE_UNAVAILABLE', 503, '本地下载引擎正在恢复，请稍后重试');
  if (engine) {
    await engine.cancel();
    return;
  }
  const row = await prisma.download.findFirst({ where: { id, userId } });
  if (row) safeUnlink(partPathFor(downloadRoot(), row.filename));
  await prisma.download.update({
    where: { id },
    data: { status: 'cancelled', speed: BigInt(0) },
  });
}

/**
 * GM 强制取消：不检查用户归属，直接中断并清理半成品。
 */
export async function forceCancel(id: number): Promise<void> {
  const row = await prisma.download.findUnique({ where: { id } });
  if (!row) throw new AppError('NOT_FOUND', 404, '下载记录不存在');

  const ownerId = await getLocalEngineOwner(id);
  if (ownerId && ownerId !== localEngineInstanceId) {
    try {
      await controlLocalEngine(ownerId, id, 'forceCancel');
      return;
    } catch (err) {
      throw new AppError('SERVICE_UNAVAILABLE', 503, `无法联系下载引擎所有者：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const engine = engines.get(id);
  if (ownerId && !engine) throw new AppError('SERVICE_UNAVAILABLE', 503, '本地下载引擎正在恢复，请稍后重试');
  if (engine) {
    await engine.cancel();
    return;
  }

  safeUnlink(partPathFor(downloadRoot(), row.filename));
  await prisma.download.update({
    where: { id },
    data: { status: 'cancelled', speed: BigInt(0) },
  });
}

/** 删除记录时顺带清掉半成品（纯同步文件操作） */
export function purgeArtifacts(filename: string): void {
  safeUnlink(partPathFor(downloadRoot(), filename));
}

/** 删除已完成任务的物理产物（最终文件 + .part），用于本地模式删除下载记录 */
export function purgeDownloadFiles(filename: string): void {
  const root = downloadRoot();
  safeUnlink(join(root, sanitizeFilename(filename)));
  safeUnlink(partPathFor(root, filename));
}

/** 进程启动时把上一轮残留的 downloading 回落为 paused（内存态已丢失） */
export async function recoverInterrupted(): Promise<void> {
  try {
    const rows = await prisma.download.findMany({
      where: { status: 'downloading' },
      select: { id: true, metadata: true },
    });
    const staleIds: number[] = [];
    for (const row of rows) {
      const metadata = row.metadata && typeof row.metadata === 'object'
        ? row.metadata as Record<string, unknown>
        : {};
      if (typeof metadata.workerId === 'string' && metadata.workerId.length > 0) continue;
      if (await getLocalEngineOwner(row.id)) continue;
      staleIds.push(row.id);
    }
    const result = staleIds.length === 0
      ? { count: 0 }
      : await prisma.download.updateMany({
        where: { id: { in: staleIds }, status: 'downloading' },
        data: { status: 'paused', speed: BigInt(0) },
      });
    if (result.count > 0) {
      console.log(`[download-engine] 启动恢复：${result.count} 个中断任务已回落为 paused`);
    }
  } catch (err) {
    console.warn('[download-engine] 启动恢复失败（不影响 API 启动）:', err);
  }
}
