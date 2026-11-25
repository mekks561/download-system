import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transferFileFromUrl } from './file-transfer.js';

const SECRET = 'test-secret';
const PAYLOAD = Buffer.from('hello-worker-transfer');

let server: Server;
let baseUrl: string;
let root: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.headers['x-internal-secret'] !== SECRET) {
      res.statusCode = 403;
      res.end();
      return;
    }
    if (req.url === '/missing') {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (req.url === '/short') {
      // 声明比实际更长的内容，写出部分数据后断开，模拟传输中断
      res.setHeader('Content-Length', String(PAYLOAD.length + 8));
      res.write(PAYLOAD);
      setTimeout(() => res.destroy(), 10);
      return;
    }
    res.setHeader('Content-Length', String(PAYLOAD.length));
    res.end(PAYLOAD);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('无法获取测试服务端口');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dm-transfer-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function leftoverTempFiles(): string[] {
  return readdirSync(root).filter((name) => name.startsWith('.'));
}

describe('transferFileFromUrl', () => {
  it('下载成功时写正式文件并清理临时文件', async () => {
    const result = await transferFileFromUrl({
      url: `${baseUrl}/file`,
      root,
      filename: 'a.bin',
      secret: SECRET,
    });

    expect(result).toEqual({ path: join(root, 'a.bin'), size: PAYLOAD.length, reused: false });
    expect(readFileSync(join(root, 'a.bin'))).toEqual(PAYLOAD);
    expect(leftoverTempFiles()).toEqual([]);
  });

  it('目标已有同尺寸文件时复用且不重写', async () => {
    const target = join(root, 'b.bin');
    writeFileSync(target, PAYLOAD);

    const result = await transferFileFromUrl({
      url: `${baseUrl}/file`,
      root,
      filename: 'b.bin',
      secret: SECRET,
    });

    expect(result.reused).toBe(true);
    expect(readFileSync(target)).toEqual(PAYLOAD);
    expect(leftoverTempFiles()).toEqual([]);
  });

  it('目标同名但尺寸不同时拒绝覆盖并保留原文件', async () => {
    const target = join(root, 'c.bin');
    writeFileSync(target, 'old');

    await expect(
      transferFileFromUrl({ url: `${baseUrl}/file`, root, filename: 'c.bin', secret: SECRET })
    ).rejects.toThrow('拒绝覆盖');
    expect(readFileSync(target, 'utf8')).toBe('old');
    expect(leftoverTempFiles()).toEqual([]);
  });

  it('字节数与 Content-Length 不一致时失败且不留残留', async () => {
    await expect(
      transferFileFromUrl({ url: `${baseUrl}/short`, root, filename: 'd.bin', secret: SECRET })
    ).rejects.toThrow();
    expect(existsSync(join(root, 'd.bin'))).toBe(false);
    expect(leftoverTempFiles()).toEqual([]);
  });

  it('非 200 响应直接失败', async () => {
    await expect(
      transferFileFromUrl({ url: `${baseUrl}/missing`, root, filename: 'e.bin', secret: SECRET })
    ).rejects.toThrow('404');
    expect(leftoverTempFiles()).toEqual([]);
  });

  it('内部密钥错误时失败', async () => {
    await expect(
      transferFileFromUrl({ url: `${baseUrl}/file`, root, filename: 'f.bin', secret: 'wrong' })
    ).rejects.toThrow('403');
    expect(leftoverTempFiles()).toEqual([]);
  });

  it('拒绝目录穿越文件名', async () => {
    await expect(
      transferFileFromUrl({ url: `${baseUrl}/file`, root, filename: '../escape.bin', secret: SECRET })
    ).rejects.toThrow('非法文件名');
    await expect(
      transferFileFromUrl({ url: `${baseUrl}/file`, root, filename: 'nested/x.bin', secret: SECRET })
    ).rejects.toThrow('非法文件名');
  });
});
