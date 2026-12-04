import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { createConnection } from 'node:net';
import { createRendererServer } from './renderer-server.js';

let directory: string;
let renderer: Awaited<ReturnType<typeof createRendererServer>> | undefined;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dm-renderer-'));
  await writeFile(join(directory, 'index.html'), '<html>Desktop</html>');
  await writeFile(join(directory, 'main.js'), 'window.loaded = true;');
});
afterEach(async () => { renderer?.close(); renderer = undefined; await rm(directory, { recursive: true, force: true }); });

it('serves built assets with correct MIME types and supports SPA refresh', async () => {
  renderer = await createRendererServer(directory, 1);
  expect(renderer.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
  expect(await (await fetch(`${renderer.url}/downloads?tab=active`)).text()).toContain('Desktop');
  const script = await fetch(`${renderer.url}/main.js`);
  expect(script.headers.get('content-type')).toContain('javascript');
  expect(await script.text()).toContain('window.loaded');
  expect((await fetch(`${renderer.url}/missing.js`)).status).toBe(404);
  expect((await fetch(renderer.url, { method: 'HEAD' })).headers.get('content-length')).toBe('20');
});

it('rejects encoded path traversal and hidden files', async () => {
  renderer = await createRendererServer(directory, 1);
  expect((await fetch(`${renderer.url}/.env`)).status).toBe(403);
  expect((await fetch(`${renderer.url}/%2e%2e%5csecret.txt`)).status).toBe(403);
});

it('streams same-origin API requests, preserves cookies and forwards Socket.IO polling', async () => {
  const api = createServer((req, res) => {
    let body = '';
    req.on('data', (data: Buffer) => { body += data; });
    req.on('end', () => { res.writeHead(201, { 'Set-Cookie': 'csrf=token; Path=/; HttpOnly' }); res.end(JSON.stringify({ path: req.url, method: req.method, cookie: req.headers.cookie, body })); });
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const address = api.address();
  if (!address || typeof address === 'string') throw new Error('No API port');
  try {
    renderer = await createRendererServer(directory, address.port);
    const result = await fetch(`${renderer.url}/api/downloads?x=1`, { method: 'POST', headers: { Cookie: 'csrf=token' }, body: 'payload' });
    expect(result.status).toBe(201);
    expect(result.headers.get('set-cookie')).toContain('csrf=token');
    expect(await result.json()).toEqual({ path: '/api/downloads?x=1', method: 'POST', cookie: 'csrf=token', body: 'payload' });
    expect((await (await fetch(`${renderer.url}/socket.io/?transport=polling`)).json()).path).toContain('/socket.io/');
  } finally { renderer?.close(); await new Promise<void>((resolve) => api.close(() => resolve())); }
});

it('tunnels Socket.IO upgrades and subsequent data', async () => {
  const api = createServer();
  const peers = new Set<import('node:stream').Duplex>();
  api.on('upgrade', (_req, socket) => {
    peers.add(socket); socket.on('close', () => peers.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    socket.on('data', (data: Buffer) => socket.write(data));
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const address = api.address();
  if (!address || typeof address === 'string') throw new Error('No API port');
  try {
    renderer = await createRendererServer(directory, address.port);
    const url = new URL(renderer.url);
    await new Promise<void>((resolve, reject) => {
      const client = request(`${renderer!.url}/socket.io/?transport=websocket`, { headers: { Connection: 'Upgrade', Upgrade: 'websocket' } });
      client.on('upgrade', (_response, socket) => {
        socket.once('data', (data: Buffer) => { try { expect(data.toString()).toBe('echo'); socket.destroy(); resolve(); } catch (error) { reject(error); } });
        socket.write('echo');
      });
      client.on('error', reject); client.end();
    });
    // A non-Socket.IO upgrade is closed rather than forwarded.
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port: Number(url.port) }, () => socket.write('GET /private HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));
      socket.on('close', () => resolve()); socket.on('error', reject);
    });
  } finally { renderer?.close(); for (const peer of peers) peer.destroy(); await new Promise<void>((resolve) => api.close(() => resolve())); }
});

it('returns 502 when the backend is unavailable', async () => {
  renderer = await createRendererServer(directory, 1);
  expect((await fetch(`${renderer.url}/api/health`)).status).toBe(502);
});
