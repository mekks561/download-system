import { describe, expect, it } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BT_DISABLED_MESSAGE, TorrentEngine } from './torrent-engine.js';

const MAGNET = 'magnet:?xt=urn:btih:0000000000000000000000000000000000000000';

describe('TorrentEngine（BT 已下线）', () => {
  it('parseMetadata 立即失败并返回统一提示', async () => {
    await expect(TorrentEngine.parseMetadata(MAGNET)).rejects.toThrow(BT_DISABLED_MESSAGE);
  });

  it('start 立即失败，不创建下载任务', async () => {
    const engine = new TorrentEngine(join(tmpdir(), 'dm-engine-test'));
    await expect(
      engine.start({ id: 1, url: MAGNET })
    ).rejects.toThrow(BT_DISABLED_MESSAGE);
  });

  it('pause / cancel 可安全收尾', async () => {
    const engine = new TorrentEngine(join(tmpdir(), 'dm-engine-test'));
    await expect(engine.pause()).resolves.toBeUndefined();
    await expect(engine.cancel()).resolves.toBeUndefined();
  });
});
