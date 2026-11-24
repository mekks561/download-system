import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * 完成落库回归（mock prisma，不连库）。
 *
 * worker 的完成上报里带 downloadedBytes/totalBytes（字符串形式的大整数），
 * api 侧必须与 status 一起写进 downloads 表，否则 progress / total_bytes /
 * completed_at 会一直是默认值。
 */
const { downloadUpdate, downloadFindUnique } = vi.hoisted(() => ({
  downloadUpdate: vi.fn(),
  downloadFindUnique: vi.fn(),
}));

vi.mock('../config/prisma', () => ({
  prisma: { download: { update: downloadUpdate, findUnique: downloadFindUnique } },
}));

import { completeDownloadInternal } from './download.service.js';

const baseRow = {
  id: 7,
  userId: 2,
  url: 'https://example.com/a.zip',
  filename: 'a.zip',
  status: 'downloading',
  progress: 0,
  downloadedBytes: 0n,
  totalBytes: 0n,
  speed: 0n,
  resumePosition: 0n,
  metadata: null,
  createdAt: new Date('2026-10-28T09:00:00.000Z'),
  completedAt: null,
};

/** 取最后一次 update 的 data 载荷 */
function lastData(): Record<string, unknown> {
  const call = downloadUpdate.mock.calls.at(-1) as [{ data: Record<string, unknown> }];
  return call[0].data;
}

describe('completeDownloadInternal', () => {
  beforeEach(() => {
    downloadUpdate.mockReset();
    downloadFindUnique.mockReset();
    downloadFindUnique.mockResolvedValue({ metadata: { workerId: 'w1', fullPath: '/old/path' } });
    downloadUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      ...baseRow,
      ...data,
    }));
  });

  it('把 worker 上报的字节数与完成时间写入主表', async () => {
    const before = Date.now();

    await completeDownloadInternal(7, {
      downloadedBytes: '224203120',
      totalBytes: '224203120',
      progress: 100,
    });

    const data = lastData();
    expect(downloadUpdate.mock.calls[0][0].where).toEqual({ id: 7 });
    expect(data.status).toBe('completed');
    expect(data.progress).toBe(100);
    expect(data.downloadedBytes).toBe(224203120n);
    expect(data.totalBytes).toBe(224203120n);
    expect(data.completedAt).toBeInstanceOf(Date);
    expect((data.completedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
  });

  it('字节数缺失或非法时不写入（保留原值，不误记为 0）', async () => {
    await completeDownloadInternal(7, {
      downloadedBytes: 'not-a-number',
      totalBytes: undefined,
    });

    const data = lastData();
    expect(data.downloadedBytes).toBeUndefined();
    expect(data.totalBytes).toBeUndefined();
    // progress 缺省时按完成处理
    expect(data.progress).toBe(100);
    expect(data.completedAt).toBeInstanceOf(Date);
  });

  it('progress 越界时收敛到 0-100', async () => {
    await completeDownloadInternal(7, { progress: 140 });
    expect(lastData().progress).toBe(100);

    downloadUpdate.mockClear();
    await completeDownloadInternal(7, { progress: -5 });
    expect(lastData().progress).toBe(0);
  });

  it('负数字节数不被接受', async () => {
    await completeDownloadInternal(7, { downloadedBytes: '-1' });
    expect(lastData().downloadedBytes).toBeUndefined();
  });

  it('状态与 metadata 合并为单次 update，并回写真实文件名', async () => {
    await completeDownloadInternal(7, {
      filename: 'a (1).zip',
      totalBytes: '10',
      metadata: { fullPath: '/new/path/a (1).zip' },
    });

    expect(downloadFindUnique).toHaveBeenCalledTimes(1);
    expect(downloadUpdate).toHaveBeenCalledTimes(1);

    const data = lastData();
    expect(data.filename).toBe('a (1).zip');
    expect(data.metadata).toEqual({ workerId: 'w1', fullPath: '/new/path/a (1).zip' });
  });
});
