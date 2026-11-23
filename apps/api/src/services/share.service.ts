import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '../config/prisma.js';
import { AppError } from '../utils/errors.js';
import { serializeShare } from '../utils/serialize.js';
import type { ShareCreate, ShareUpdate } from '@dm/shared';

export async function listShares(userId: number) {
  const rows = await prisma.share.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
  });
  return rows.map(serializeShare);
}

export async function createShare(userId: number, input: ShareCreate) {
  // IDOR 防护：校验 fileId 归属当前用户，禁止对他人文件创建分享
  const file = await prisma.file.findFirst({ where: { id: input.fileId, userId } });
  if (!file) throw new AppError('NOT_FOUND', 404, '文件不存在');

  const token = crypto.randomUUID();
  // 密码哈希存储，避免明文泄露
  const passwordHash = input.password ? await bcrypt.hash(input.password, 10) : null;
  const row = await prisma.share.create({
    data: {
      userId,
      fileId: input.fileId,
      token,
      password: passwordHash,
      expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
      downloadLimit: input.downloadLimit ?? null,
      status: 'active',
    },
  });
  return serializeShare(row);
}

export async function updateShare(
  id: number,
  userId: number,
  data: ShareUpdate,
) {
  const existing = await prisma.share.findFirst({ where: { id, userId } });
  if (!existing) throw new AppError('NOT_FOUND', 404, '分享不存在');
  // 仅取白名单字段，防止越权改写 userId/fileId/token 等
  const { status } = data;
  const row = await prisma.share.update({
    where: { id },
    data: { status },
  });
  return serializeShare(row);
}

export async function deleteShare(id: number, userId: number) {
  const existing = await prisma.share.findFirst({ where: { id, userId } });
  if (!existing) throw new AppError('NOT_FOUND', 404, '分享不存在');
  await prisma.share.delete({ where: { id } });
}

// --------------------------------------------------
// 公开访问（无需登录）：按 token 解析分享
// --------------------------------------------------

export interface PublicShareFile {
  id: number;
  original_name: string;
  file_size: number;
  mime_type: string;
  requires_password: boolean;
  is_available: boolean;
  expires_at: string | null;
  remaining_downloads: number;
}

async function loadPublicShare(token: string) {
  const share = await prisma.share.findUnique({ where: { token }, include: { file: true } });
  if (!share) throw new AppError('NOT_FOUND', 404, '分享链接无效');
  if (share.status !== 'active') throw new AppError('GONE', 410, '分享链接已失效');
  if (share.expiresAt && share.expiresAt.getTime() < Date.now()) {
    throw new AppError('GONE', 410, '分享链接已过期');
  }
  if (share.downloadLimit !== null && share.downloadCount >= share.downloadLimit) {
    throw new AppError('GONE', 410, '分享下载次数已用尽');
  }
  return share;
}

async function assertPassword(share: { password: string | null }, password?: string) {
  if (!share.password) return;
  if (!password) throw new AppError('PASSWORD_REQUIRED', 401, '请输入访问密码');
  const ok = await bcrypt.compare(password, share.password);
  if (!ok) throw new AppError('PASSWORD_INVALID', 401, '访问密码错误');
}

function toPublicShare(
  share: Awaited<ReturnType<typeof loadPublicShare>>,
): PublicShareFile {
  return {
    id: share.file.id,
    original_name: share.file.name,
    file_size: Number(share.file.size),
    mime_type: share.file.type,
    requires_password: share.password !== null,
    is_available: true,
    expires_at: share.expiresAt ? share.expiresAt.toISOString() : null,
    remaining_downloads:
      share.downloadLimit === null
        ? -1
        : Math.max(0, share.downloadLimit - share.downloadCount),
  };
}

export async function getPublicShare(token: string, password?: string) {
  const share = await loadPublicShare(token);
  await assertPassword(share, password);
  return toPublicShare(share);
}

/** 校验密码与配额后返回文件归属，由调用方走统一流式解析链 */
export async function authorizePublicDownload(token: string, password?: string) {
  const share = await loadPublicShare(token);
  await assertPassword(share, password);

  await prisma.share.update({
    where: { id: share.id },
    data: { downloadCount: { increment: 1 } },
  });

  return { fileId: share.fileId, userId: share.userId };
}
