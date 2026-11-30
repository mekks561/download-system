import { basename } from 'node:path';
import axios from 'axios';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma.js';
import { AppError } from '../utils/errors.js';
import { serializeFile } from '../utils/serialize.js';
import { downloadRoot } from './download-engine.service.js';
import { archiveFile, purgeArchivedFile, restoreArchivedFile } from './file-archive.js';
import { workerManager } from './worker-manager.service.js';
import { getInternalSecret } from '../config/internal-secret.js';
import type { FileCreateFolder, FileRename, FileMove } from '@dm/shared';

export async function listFiles(userId: number, parentId?: number | null) {
  const rows = await prisma.file.findMany({
    where: { userId, parentId: parentId ?? null },
    orderBy: [{ isDirectory: 'desc' }, { name: 'asc' }],
  });
  return rows.map(serializeFile);
}

export async function createFolder(userId: number, input: FileCreateFolder) {
  const basePath =
    input.parentId === null || input.parentId === undefined
      ? ''
      : (await prisma.file.findFirst({
          where: { id: input.parentId, userId, isDirectory: true },
        }))?.path;
  if (input.parentId !== null && input.parentId !== undefined && basePath === undefined) {
    throw new AppError('NOT_FOUND', 404, '父文件夹不存在');
  }
  const path = basePath ? `${basePath}/${input.name}` : `/${input.name}`;
  const row = await prisma.file.create({
    data: {
      userId,
      name: input.name,
      path,
      type: 'directory',
      isDirectory: true,
      parentId: input.parentId ?? null,
    },
  });
  return serializeFile(row);
}

export async function renameFile(id: number, userId: number, input: FileRename) {
  const existing = await prisma.file.findFirst({ where: { id, userId } });
  if (!existing) throw new AppError('NOT_FOUND', 404, '文件不存在');
  const row = await prisma.file.update({
    where: { id },
    data: { name: input.name },
  });
  return serializeFile(row);
}

export async function moveFile(id: number, userId: number, input: FileMove) {
  const existing = await prisma.file.findFirst({ where: { id, userId } });
  if (!existing) throw new AppError('NOT_FOUND', 404, '文件不存在');
  if (input.parentId !== null) {
    const parent = await prisma.file.findFirst({
      where: { id: input.parentId, userId, isDirectory: true },
    });
    if (!parent) throw new AppError('NOT_FOUND', 404, '目标文件夹不存在');
  }
  const row = await prisma.file.update({
    where: { id },
    data: { parentId: input.parentId },
  });
  return serializeFile(row);
}

const INTERNAL_HEADERS = () => ({
  'X-Internal-Secret': getInternalSecret(),
});

/**
 * 删除文件/文件夹并同步删除实体。
 *
 * 顺序固定：先移入 `.trash`（可恢复）→ 删除 files（按需删 downloads）行 →
 * 最后清空 `.trash`。任何一步失败都不会出现「行没了、文件还在原目录」。
 * 存储节点离线时保留全部行并返回 503。
 */
export async function deleteFile(id: number, userId: number) {
  const root = await prisma.file.findFirst({ where: { id, userId } });
  if (!root) throw new AppError('NOT_FOUND', 404, '文件不存在');

  const rows = await collectTree(root);
  const downloadIds = rows
    .filter((row) => row.source === 'download' && row.sourceId !== null)
    .map((row) => row.sourceId as number);

  const downloads = downloadIds.length > 0
    ? await prisma.download.findMany({ where: { id: { in: downloadIds }, userId } })
    : [];
  const downloadById = new Map(downloads.map((row) => [row.id, row]));

  // 先把所有目标解析出来，并在此阶段就拒绝离线节点（避免移动了一半才发现不可用）
  const targets: Array<{
    filename: string;
    workerId?: string;
    worker?: { ip: string; port: number };
    location: string | null;
  }> = [];

  for (const row of rows) {
    if (row.isDirectory || row.sourceId === null) continue;
    const download = downloadById.get(row.sourceId);
    if (!download) continue;

    const metadata = (download.metadata ?? {}) as Record<string, unknown>;
    const workerId = typeof metadata.workerId === 'string' ? metadata.workerId : undefined;
    const worker = workerId ? getOnlineWorker(workerId) : undefined;
    targets.push({ filename: download.filename, workerId, worker, location: null });
  }

  const moved: typeof targets = [];
  try {
    // 1. 移入回收目录（同分区 rename，跨分区回退 copy+校验）
    for (const target of targets) {
      target.location = target.worker
        ? await moveOnWorkerToTrash(target.worker, target.filename)
        : moveLocallyToTrash(target.filename);
      moved.push(target);
    }

    // 2. 删除数据库行：File 树级联删除，来源下载记录一并删除
    await prisma.$transaction([
      prisma.file.delete({ where: { id: root.id } }),
      ...(downloadIds.length > 0
        ? [prisma.download.deleteMany({ where: { id: { in: downloadIds }, userId } })]
        : []),
    ]);
  } catch (err) {
    // 数据库删除失败时把已经移动的文件放回原位，保持「记录仍在、文件也在」
    await restoreMoved(moved);
    throw err;
  }

  // 3. 清空回收目录：失败只告警，不再回滚（文件已从原目录移除，可人工清理）
  for (const target of moved) {
    if (!target.location) continue;
    try {
      if (target.worker) {
        await purgeTrashOnWorker(target.worker, target.location);
      } else {
        purgeArchivedFile(downloadRoot(), target.location);
      }
    } catch (err) {
      console.warn(`[FileService] 清理回收目录失败: ${target.location}`, err);
    }
  }
}

async function collectTree(root: {
  id: number;
  userId: number;
  isDirectory: boolean;
  source: string;
  sourceId: number | null;
}) {
  const rows: Array<{
    id: number;
    userId: number;
    isDirectory: boolean;
    source: string;
    sourceId: number | null;
  }> = [root];
  let frontier = [root.id];

  while (frontier.length > 0) {
    const children = await prisma.file.findMany({
      where: { parentId: { in: frontier }, userId: root.userId },
      select: { id: true, userId: true, isDirectory: true, source: true, sourceId: true },
    });
    if (children.length === 0) break;
    rows.push(...children);
    frontier = children.map((row) => row.id);
  }

  return rows;
}

function getOnlineWorker(workerId: string) {
  const worker = workerManager.getWorker(workerId);
  if (!worker) {
    throw new AppError(
      'SERVICE_UNAVAILABLE',
      503,
      `存储节点 ${workerId} 离线，暂不能删除文件，记录已保留`,
    );
  }
  return worker;
}

function moveLocallyToTrash(filename: string): string | null {
  try {
    return archiveFile(downloadRoot(), filename, 'delete').location;
  } catch (err) {
    // 文件已不存在视为幂等成功，不阻塞删除记录
    if (err instanceof Error && err.message.includes('丢失')) return null;
    throw err;
  }
}

async function moveOnWorkerToTrash(
  worker: { ip: string; port: number },
  filename: string,
): Promise<string | null> {
  const response = await axios.post(
    `http://${worker.ip}:${worker.port}/internal/archive`,
    { filename, action: 'delete' },
    { headers: INTERNAL_HEADERS(), timeout: 60000, validateStatus: () => true },
  );
  const result = response.data as { success?: boolean; location?: string; error?: string };

  if (response.status === 200 && result.success === true) {
    return result.location ?? null;
  }
  if (typeof result.error === 'string' && result.error.includes('丢失')) {
    return null;
  }
  throw new AppError(
    'INTERNAL_ERROR',
    502,
    `存储节点 ${worker.ip}:${worker.port} 归档失败，记录已保留: ${result.error ?? response.status}`,
  );
}

async function purgeTrashOnWorker(worker: { ip: string; port: number }, location: string) {
  const response = await axios.post(
    `http://${worker.ip}:${worker.port}/internal/archive/purge`,
    { location },
    { headers: INTERNAL_HEADERS(), timeout: 60000, validateStatus: () => true },
  );
  const result = response.data as { success?: boolean; error?: string };
  if (response.status !== 200 || result.success !== true) {
    throw new Error(result.error ?? `HTTP ${response.status}`);
  }
}

async function restoreMoved(
  moved: Array<{
    filename: string;
    worker?: { ip: string; port: number };
    location: string | null;
  }>,
) {
  for (const target of moved) {
    if (!target.location) continue;
    try {
      if (target.worker) {
        await axios.post(
          `http://${target.worker.ip}:${target.worker.port}/internal/restore`,
          { filename: target.filename, location: target.location },
          { headers: INTERNAL_HEADERS(), timeout: 60000, validateStatus: () => true },
        );
      } else {
        restoreArchivedFile(downloadRoot(), target.filename, target.location);
      }
    } catch (err) {
      console.warn(`[FileService] 回滚移动失败: ${target.filename}`, err);
    }
  }
}

export async function searchFiles(userId: number, query: string) {
  const rows = await prisma.file.findMany({
    where: { userId, name: { contains: query } },
    orderBy: { createdAt: 'desc' },
  });
  return rows.map(serializeFile);
}

// --------------------------------------------------
// 下载完成登记 files 行
// --------------------------------------------------

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  svg: 'image/svg+xml', webp: 'image/webp',
  mp4: 'video/mp4', mov: 'video/quicktime', avi: 'video/x-msvideo',
  mkv: 'video/x-matroska', webm: 'video/webm',
  mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg',
  pdf: 'application/pdf', zip: 'application/zip', rar: 'application/x-rar-compressed',
  tar: 'application/x-tar', gz: 'application/gzip', ['7z']: 'application/x-7z-compressed',
  txt: 'text/plain', md: 'text/markdown', json: 'application/json',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function guessMimeType(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

/** 与下载引擎一致的落盘文件名清洗规则 */
function sanitizeName(raw: string): string {
  const value = basename(raw).replace(/\p{Cc}/gu, '').trim();
  return (value.length > 0 ? value : 'download').slice(0, 200);
}

/** 同名时生成 `name (n).ext`，与物理文件的自动改名规则保持一致 */
function uniqueName(raw: string, taken: Set<string>): string {
  const sanitized = sanitizeName(raw);
  const dot = sanitized.lastIndexOf('.');
  const stem = dot > 0 ? sanitized.slice(0, dot) : sanitized;
  const ext = dot > 0 ? sanitized.slice(dot) : '';

  let candidate = sanitized;
  for (let i = 1; i < 10000 && taken.has(candidate.toLowerCase()); i += 1) {
    candidate = `${stem} (${i})${ext}`;
  }
  return candidate;
}

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/**
 * 下载完成后在 files 根目录登记一行。
 *
 * - 幂等键 `(source, sourceId)`：同一任务重复上报只返回已有行；
 * - 同名自动改名，与原目录已有项保留两份；
 * - 名字冲突在事务内重算，最多重试 3 次（并发写入时唯一键会再次撞车）。
 */
export async function registerDownloadFile(input: {
  userId: number;
  downloadId: number;
  filename: string;
  size: bigint;
}) {
  let lastError: unknown;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await prisma.$transaction(async (tx) => {
        const existing = await tx.file.findFirst({
          where: { source: 'download', sourceId: input.downloadId },
        });
        if (existing) return serializeFile(existing);

        const siblings = await tx.file.findMany({
          where: { userId: input.userId, parentId: null },
          select: { name: true },
        });
        const taken = new Set(siblings.map((row) => row.name.toLowerCase()));
        const name = uniqueName(input.filename, taken);

        const row = await tx.file.create({
          data: {
            userId: input.userId,
            name,
            path: `/${name}`,
            type: guessMimeType(name),
            size: input.size,
            isDirectory: false,
            parentId: null,
            source: 'download',
            sourceId: input.downloadId,
          },
        });
        return serializeFile(row);
      });
    } catch (err) {
      lastError = err;
      if (!isUniqueConstraintError(err)) throw err;
    }
  }

  throw lastError;
}
