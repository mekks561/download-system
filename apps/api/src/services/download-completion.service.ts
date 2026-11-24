import { basename } from 'node:path';
import * as downloadService from './download.service.js';
import * as fileService from './file.service.js';

export interface DownloadCompletionPayload {
  taskId: number;
  userId: number;
  downloadedBytes?: string;
  totalBytes?: string;
  progress?: number;
  /** Worker 上报的真实落盘文件名（引擎重名后会改名） */
  filename?: string;
  fullPath?: string;
}

export interface DownloadCompletionResult {
  filename: string;
  persisted: boolean;
}

function toNumber(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  try {
    const parsed = BigInt(value);
    return parsed >= 0n ? Number(parsed) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 下载完成的统一收口：一次写库 + 登记 files 行。
 *
 * 之前状态写与 metadata 写是两条并发 update，MariaDB 会抛 1020
 * （Record has changed since last read），Promise.all reject 后
 * registerDownloadFile 被连带跳过。现在：
 * 1. 状态/字节数/filename/metadata 合并为单次带重试的 update；
 * 2. 无论完成写是否成功，都继续尝试登记，绝不被上游异常静默跳过；
 * 3. 完成写失败时兜底修复 filename，保证下载记录与磁盘文件名一致。
 */
export async function completeDownloadAndRegister(
  payload: DownloadCompletionPayload,
): Promise<DownloadCompletionResult> {
  // 真实落盘名以完整路径的 basename 为准（引擎重名改名的最终结果），
  // 上报的 filename 只作兜底：旧版引擎可能仍传改名前的原始名。
  const fullPathName =
    typeof payload.fullPath === 'string' && payload.fullPath.trim() !== ''
      ? basename(payload.fullPath)
      : undefined;
  const reportedFilename =
    typeof payload.filename === 'string' && payload.filename.trim() !== ''
      ? payload.filename
      : undefined;
  const actualFilename = fullPathName ?? reportedFilename;

  const metadataPatch = payload.fullPath ? { fullPath: payload.fullPath } : undefined;

  let completed: Awaited<ReturnType<typeof downloadService.completeDownloadInternal>> | null = null;
  try {
    completed = await downloadService.completeDownloadInternal(payload.taskId, {
      downloadedBytes: payload.downloadedBytes,
      totalBytes: payload.totalBytes,
      progress: payload.progress,
      filename: actualFilename,
      metadata: metadataPatch,
    });
  } catch (err) {
    console.error(`[DownloadCompletion] 完成落库失败 task=${payload.taskId}:`, err);
  }

  const resolvedFilename = actualFilename ?? completed?.filename ?? 'unknown';

  if (!completed) {
    // 状态写整体失败时仍尽力保证「下载记录文件名 = 磁盘文件名」
    await downloadService
      .updateDownloadFilenameInternal(payload.taskId, resolvedFilename)
      .catch((err: unknown) => {
        console.error(`[DownloadCompletion] 兜底写 filename 失败 task=${payload.taskId}:`, err);
      });
  }

  const size =
    completed?.totalBytes ??
    toNumber(payload.totalBytes) ??
    toNumber(payload.downloadedBytes) ??
    0;

  // 登记自身失败只记日志；但绝不能因为上面的写入失败而不执行
  await fileService
    .registerDownloadFile({
      userId: payload.userId,
      downloadId: payload.taskId,
      filename: resolvedFilename,
      size: BigInt(Math.max(0, Math.trunc(size))),
    })
    .catch((err: unknown) => {
      console.error(`[DownloadCompletion] 登记 files 行失败 task=${payload.taskId}:`, err);
    });

  return { filename: resolvedFilename, persisted: completed !== null };
}
