import { prisma } from '../config/prisma.js';
import { AppError } from '../utils/errors.js';
import { serializeDownload } from '../utils/serialize.js';
import { DownloadStatus } from '@dm/shared';
import type { DownloadCreate, DownloadUpdate } from '@dm/shared';
import type { downloads_status, Prisma } from '@prisma/client';

export async function getUserStorageUsage(userId: number): Promise<bigint> {
  const result = await prisma.download.aggregate({
    where: { 
      userId,
      status: { in: ['completed', 'downloading', 'paused'] } 
    },
    _sum: { totalBytes: true }
  });
  return result._sum.totalBytes ?? 0n;
}

export async function getUserQuota(userId: number): Promise<bigint> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { storageQuota: true }
  });
  return user?.storageQuota ?? 0n;
}

export async function listDownloads(userId: number) {
  const rows = await prisma.download.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
  });
  return rows.map(serializeDownload);
}

export async function getDownloadById(id: number, userId: number) {
  const row = await prisma.download.findFirst({ where: { id, userId } });
  if (!row) throw new AppError('NOT_FOUND', 404, '下载记录不存在');
  return serializeDownload(row);
}

export async function createDownload(userId: number, input: DownloadCreate) {
  let filename = input.filename;
  if (!filename) {
    try {
      filename = new URL(input.url).pathname.split('/').pop() || 'download';
    } catch {
      filename = 'torrent_file';
    }
  }
  
  const row = await prisma.download.create({
    data: {
      userId,
      url: input.url,
      filename,
      metadata: input.metadata,
    },
  });
  return serializeDownload(row);
}

export async function updateDownloadStatus(
  id: number,
  userId: number,
  status: DownloadStatus,
) {
  const existing = await prisma.download.findFirst({ where: { id, userId } });
  if (!existing) throw new AppError('NOT_FOUND', 404, '下载记录不存在');
  const row = await prisma.download.update({
    where: { id },
    data: { status: status as downloads_status },
  });
  return serializeDownload(row);
}

export async function getDownloadByIdSimple(id: number) {
  return await prisma.download.findUnique({ where: { id } });
}

export async function updateDownloadStatusInternal(
  id: number,
  status: DownloadStatus,
) {
  const row = await prisma.download.update({
    where: { id },
    data: { status: status as downloads_status },
  });
  return serializeDownload(row);
}

/**
 * 完成落库：worker 上报的完成负载里带字节数，必须与 status 一起写入，
 * 否则 progress / total_bytes / completed_at 会一直是默认值。
 * 解析失败的字节数不写入（保留原值），避免把未知大小误记成 0。
 */
export async function completeDownloadInternal(
  id: number,
  data: { downloadedBytes?: string; totalBytes?: string; progress?: number; filename?: string },
) {
  const parseBytes = (value: string | undefined): bigint | undefined => {
    if (value === undefined || value.trim() === '') return undefined;
    try {
      const parsed = BigInt(value);
      return parsed >= 0n ? parsed : undefined;
    } catch {
      return undefined;
    }
  };

  const progress =
    typeof data.progress === 'number' && Number.isFinite(data.progress)
      ? Math.min(100, Math.max(0, data.progress))
      : 100;

  // 引擎遇到同名文件会自动改名，worker 上报的 filename 才是真实落盘名；
  // 不写回会导致流式下载与删除都按旧名字找文件（404 或删错目标）。
  const actualFilename = typeof data.filename === 'string' && data.filename.trim() !== ''
    ? data.filename
    : undefined;

  const row = await prisma.download.update({
    where: { id },
    data: {
      status: 'completed',
      progress,
      downloadedBytes: parseBytes(data.downloadedBytes),
      totalBytes: parseBytes(data.totalBytes),
      filename: actualFilename,
      completedAt: new Date(),
    },
  });
  return serializeDownload(row);
}

export async function updateDownloadMetadataInternal(
  id: number,
  metadata: Record<string, unknown>,
) {
  const existing = await prisma.download.findUnique({ where: { id } });
  const currentMetadata = (existing?.metadata as Record<string, unknown> | null) ?? {};

  const row = await prisma.download.update({
    where: { id },
    data: {
      metadata: { ...currentMetadata, ...metadata } as Prisma.InputJsonObject
    },
  });
  return serializeDownload(row);
}

export async function updateDownload(id: number, userId: number, input: DownloadUpdate) {
  const existing = await prisma.download.findFirst({ where: { id, userId } });
  if (!existing) throw new AppError('NOT_FOUND', 404, '下载记录不存在');

  const { status, progress, metadata } = input;
  const currentMetadata = (existing.metadata as Record<string, unknown> | null) ?? {};

  const row = await prisma.download.update({
    where: { id },
    data: {
      status: status as downloads_status | undefined,
      progress: progress ?? undefined,
      metadata: metadata ? { ...currentMetadata, ...metadata } : undefined
    },
  });
  return serializeDownload(row);
}

export async function getDownloadStats(userId: number) {
  const [total, completed, failed, sizeAgg, downloadedAgg] = await Promise.all([
    prisma.download.count({ where: { userId } }),
    prisma.download.count({ where: { userId, status: 'completed' } }),
    prisma.download.count({ where: { userId, status: 'error' } }),
    prisma.download.aggregate({ where: { userId }, _sum: { totalBytes: true } }),
    prisma.download.aggregate({ where: { userId }, _sum: { downloadedBytes: true } }),
  ]);
  return {
    totalDownloads: total,
    completedDownloads: completed,
    failedDownloads: failed,
    totalSize: Number(sizeAgg._sum.totalBytes ?? 0),
    downloadedSize: Number(downloadedAgg._sum.downloadedBytes ?? 0),
  };
}

export async function clearCompleted(userId: number) {
  const result = await prisma.download.deleteMany({
    where: { userId, status: 'completed' },
  });
  return { deleted: result.count };
}

export async function deleteDownload(id: number, userId: number) {
  const existing = await prisma.download.findFirst({ where: { id, userId } });
  if (!existing) throw new AppError('NOT_FOUND', 404, '下载记录不存在');
  await prisma.download.delete({ where: { id } });
}

export async function getUnfinishedTasksByWorkerId(workerId: string) {
  // 查找绑定在该 worker 且未完成的任务
  // MariaDB 不支持 Prisma 的 Json path 数组过滤，先按状态查再在内存按 workerId 过滤
  const rows = await prisma.download.findMany({
    where: {
      status: { in: ['downloading', 'pending', 'paused'] }
    }
  });
  return rows.filter(
    r => (r.metadata as Record<string, unknown> | null)?.workerId === workerId
  );
}
