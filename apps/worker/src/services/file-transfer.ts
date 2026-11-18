import axios from 'axios';
import { createWriteStream, existsSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

export interface TransferResult {
  path: string;
  size: number;
  /** 目标节点已有同尺寸文件，未重复写入 */
  reused: boolean;
}

function safeUnlink(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // 清理临时文件失败不应掩盖主流程错误
  }
}

/**
 * 从源节点的内部流接口拉取文件到本地下载根目录。
 *
 * 数据安全
 * --------
 * - 先写隐藏临时文件，校验 Content-Length/实际字节数后再 rename 成正式文件名；
 *   中途失败只删临时文件，源节点和目标正式文件都不受影响。
 * - 目标已存在同尺寸文件时复用并丢弃临时文件；尺寸不同则报错，绝不覆盖。
 */
export async function transferFileFromUrl(options: {
  url: string;
  root: string;
  filename: string;
  secret: string;
}): Promise<TransferResult> {
  const { url, root, filename, secret } = options;
  if (!filename || basename(filename) !== filename || filename === '.' || filename === '..') {
    throw new Error(`非法文件名: ${filename}`);
  }

  const finalPath = resolve(root, filename);
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!finalPath.startsWith(rootPrefix)) {
    throw new Error(`路径越界: ${filename}`);
  }

  const tempPath = join(root, `.${filename}.migrating-${process.pid}-${Date.now()}`);

  try {
    const response = await axios({
      method: 'get',
      url,
      responseType: 'stream',
      headers: { 'X-Internal-Secret': secret },
      timeout: 0,
      validateStatus: (status: number) => status === 200,
    });

    const contentLength = Number(response.headers['content-length']);
    const stream = response.data as NodeJS.ReadableStream;
    await pipeline(stream, createWriteStream(tempPath));

    const size = statSync(tempPath).size;
    if (Number.isFinite(contentLength) && contentLength > 0 && size !== contentLength) {
      throw new Error(`传输字节数不一致: 期望 ${contentLength}，实际 ${size}`);
    }

    if (existsSync(finalPath)) {
      if (statSync(finalPath).size === size) {
        safeUnlink(tempPath);
        return { path: finalPath, size, reused: true };
      }
      throw new Error('目标节点已存在同名且尺寸不同的文件，拒绝覆盖');
    }

    renameSync(tempPath, finalPath);
    return { path: finalPath, size, reused: false };
  } catch (err) {
    safeUnlink(tempPath);
    throw err instanceof Error ? err : new Error(String(err));
  }
}
