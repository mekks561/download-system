import { expect, it } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpEngine } from './http-engine.js';

it('downloads HTTP content after removing the unused BT runtime', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dm-http-'));
  const body = Buffer.from('HTTP engine regression');
  const server = createServer((_req, res) => { res.writeHead(200, { 'content-length': body.length }); res.end(body); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    const engine = new HttpEngine(dir);
    const completed = new Promise<string>((resolve, reject) => {
      engine.once('complete', (result) => resolve(result.path));
      engine.once('error', reject);
    });
    await engine.start({ id: 1, url: `http://127.0.0.1:${address.port}/fixture.txt`, filename: 'fixture.txt' });
    expect(await readFile(await completed)).toEqual(body);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
