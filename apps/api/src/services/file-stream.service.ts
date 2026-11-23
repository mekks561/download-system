import type { Response } from 'express';
import { prisma } from '../config/prisma.js';
import { AppError } from '../utils/errors.js';
import { serializeDownload } from '../utils/serialize.js';
import { streamDownloadFile } from './download-manager.service.js';

/**
 * 文件管理页 / 分享的统一下载入口。
 *
 * 只信任 `File.source + sourceId`，不读取 `File.path`：
 * 真实位置由来源下载记录（及其实时 workerId）推导，迁移后 File 行无需改动。
 *
 * 失败语义：
 * - 记录不存在：404
 * - 来源下载记录已删除：410（索引失效）
 * - 存储节点离线：503（由 streamDownloadFile 抛出）
 * - 物理文件缺失：404
 */
export async function streamFileContent(fileId: number, userId: number, res: Response) {
  const file = await prisma.file.findFirst({ where: { id: fileId, userId } });
  if (!file) throw new AppError('NOT_FOUND', 404, '文件不存在');
  if (file.isDirectory) throw new AppError('BAD_REQUEST', 400, '文件夹不支持下载');
  if (file.source !== 'download' || file.sourceId === null) {
    throw new AppError('NOT_FOUND', 404, '该文件暂不支持下载');
  }

  const download = await prisma.download.findUnique({ where: { id: file.sourceId } });
  if (!download || download.userId !== userId) {
    throw new AppError('GONE', 410, '来源下载记录已删除，文件索引已失效');
  }

  await streamDownloadFile(serializeDownload(download), res);
}
