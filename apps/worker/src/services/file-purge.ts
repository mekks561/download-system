import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { partPathFor, sanitizeFilename } from '@dm/engine';
import { archiveFile, purgeArchivedFile } from './file-archive.js';

export interface PurgeResult {
  existed: boolean;
  partExisted: boolean;
}

/**
 * 清理一个下载任务的全部物理产物：最终文件与 .part 临时文件。
 *
 * 顺序固定为「先原子移入 .trash，再立即清空」：直接 unlink 时若文件仍被
 * 引擎写入，删除结果不可观测；先移动再清理，任何一步失败都不会留下
 * 「数据库说删了、原目录还占着空间」的状态。
 */
export function purgeDownloadFiles(root: string, filename: string): PurgeResult {
  const result: PurgeResult = { existed: false, partExisted: false };
  if (!filename) return result;

  // 引擎落盘时会对文件名做 sanitize，这里必须用同一套规则才能找到真实文件
  const finalName = sanitizeFilename(filename);
  const partName = basename(partPathFor(root, filename));

  for (const name of [finalName, partName]) {
    if (!name || name === '.' || name === '..') continue;
    const fullPath = join(root, name);
    if (!existsSync(fullPath)) continue;

    const { location } = archiveFile(root, name, 'delete');
    purgeArchivedFile(root, location);

    if (name === finalName) {
      result.existed = true;
    } else {
      result.partExisted = true;
    }
  }

  return result;
}
