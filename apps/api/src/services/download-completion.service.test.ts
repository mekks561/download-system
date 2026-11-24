import { describe, it, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  completeDownloadInternal: vi.fn(),
  updateDownloadFilenameInternal: vi.fn(),
  registerDownloadFile: vi.fn(),
}));

vi.mock('./download.service.js', () => ({
  completeDownloadInternal: mocks.completeDownloadInternal,
  updateDownloadFilenameInternal: mocks.updateDownloadFilenameInternal,
}));

vi.mock('./file.service.js', () => ({
  registerDownloadFile: mocks.registerDownloadFile,
}));

import { completeDownloadAndRegister } from './download-completion.service.js';

const basePayload = {
  taskId: 7,
  userId: 2,
  downloadedBytes: '20',
  totalBytes: '20',
  progress: 100,
  filename: 'a (1).zip',
  fullPath: '/data/a (1).zip',
};

describe('completeDownloadAndRegister', () => {
  beforeEach(() => {
    mocks.completeDownloadInternal.mockReset();
    mocks.updateDownloadFilenameInternal.mockReset();
    mocks.registerDownloadFile.mockReset();
    mocks.registerDownloadFile.mockResolvedValue(undefined);
  });

  it('完成写入只调用一次，metadata 与文件名一起提交，然后登记 files', async () => {
    mocks.completeDownloadInternal.mockResolvedValue({ filename: 'a (1).zip', totalBytes: 20 });

    const result = await completeDownloadAndRegister(basePayload);

    expect(mocks.completeDownloadInternal).toHaveBeenCalledTimes(1);
    expect(mocks.completeDownloadInternal).toHaveBeenCalledWith(7, {
      downloadedBytes: '20',
      totalBytes: '20',
      progress: 100,
      filename: 'a (1).zip',
      metadata: { fullPath: '/data/a (1).zip' },
    });
    expect(mocks.registerDownloadFile).toHaveBeenCalledWith({
      userId: 2,
      downloadId: 7,
      filename: 'a (1).zip',
      size: 20n,
    });
    expect(result).toEqual({ filename: 'a (1).zip', persisted: true });
  });

  it('完成写入失败时仍登记，并用上报的真实文件名兜底修复', async () => {
    mocks.completeDownloadInternal.mockRejectedValue(new Error('(1020) Record has changed since last read'));
    mocks.updateDownloadFilenameInternal.mockResolvedValue({ filename: 'a (1).zip' });

    const result = await completeDownloadAndRegister(basePayload);

    expect(mocks.updateDownloadFilenameInternal).toHaveBeenCalledWith(7, 'a (1).zip');
    expect(mocks.registerDownloadFile).toHaveBeenCalledWith({
      userId: 2,
      downloadId: 7,
      filename: 'a (1).zip',
      size: 20n,
    });
    expect(result).toEqual({ filename: 'a (1).zip', persisted: false });
  });

  it('上报 filename 仍是改名前的旧名时，以 fullPath 的 basename 为准', async () => {
    // 旧版引擎把 .part 原始名当 filename、改名只体现在 path 里
    mocks.completeDownloadInternal.mockResolvedValue({ filename: 'a (1).zip', totalBytes: 20 });

    const result = await completeDownloadAndRegister({
      ...basePayload,
      filename: 'a.zip',
      fullPath: '/data/a (1).zip',
    });

    expect(mocks.completeDownloadInternal).toHaveBeenCalledWith(7, {
      downloadedBytes: '20',
      totalBytes: '20',
      progress: 100,
      filename: 'a (1).zip',
      metadata: { fullPath: '/data/a (1).zip' },
    });
    expect(mocks.registerDownloadFile).toHaveBeenCalledWith({
      userId: 2,
      downloadId: 7,
      filename: 'a (1).zip',
      size: 20n,
    });
    expect(result).toEqual({ filename: 'a (1).zip', persisted: true });
  });

  it('没有 fullPath 时回退使用上报的 filename', async () => {
    mocks.completeDownloadInternal.mockResolvedValue({ filename: 'a.zip', totalBytes: 20 });

    const result = await completeDownloadAndRegister({
      taskId: 7,
      userId: 2,
      downloadedBytes: '20',
      totalBytes: '20',
      progress: 100,
      filename: 'a.zip',
    });

    expect(mocks.completeDownloadInternal).toHaveBeenCalledWith(7, {
      downloadedBytes: '20',
      totalBytes: '20',
      progress: 100,
      filename: 'a.zip',
      metadata: undefined,
    });
    expect(result).toEqual({ filename: 'a.zip', persisted: true });
  });

  it('登记自身失败不会向上抛出', async () => {
    mocks.completeDownloadInternal.mockResolvedValue({ filename: 'a (1).zip', totalBytes: 20 });
    mocks.registerDownloadFile.mockRejectedValue(new Error('unique constraint'));

    await expect(completeDownloadAndRegister(basePayload)).resolves.toEqual({
      filename: 'a (1).zip',
      persisted: true,
    });
  });
});
