import { createServer, request, type Server } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Socket } from 'node:net';

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.map': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm',
};

/** Same-origin assets, API cookies and Socket.IO, bound only to loopback. */
export async function createRendererServer(directory: string, apiPort: number, listenPort = 0): Promise<{ url: string; close: () => void }> {
  const root = resolve(directory);
  await stat(join(root, 'index.html'));
  const sockets = new Set<Socket>();
  const server: Server = createServer(async (req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    if (pathname === '/api' || pathname.startsWith('/api/') || pathname.startsWith('/socket.io/')) {
      const upstream = request({ hostname: '127.0.0.1', port: apiPort, path: req.url, method: req.method,
        headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } }, (response) => {
        res.writeHead(response.statusCode || 502, response.headers);
        response.pipe(res);
        response.on('error', () => res.destroy());
      });
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.on('aborted', () => upstream.destroy());
      res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
      req.pipe(upstream);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    let file: string;
    try {
      const decoded = decodeURIComponent(pathname);
      file = resolve(root, `.${decoded}`);
      const inside = relative(root, file);
      if (inside.startsWith('..') || isAbsolute(inside) || decoded.includes('\0') || decoded.split(/[\\/]/).some((part) => part.startsWith('.'))) {
        res.writeHead(403); res.end(); return;
      }
    } catch { res.writeHead(400); res.end(); return; }
    try {
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) {
        if (extname(file)) { res.writeHead(404); res.end(); return; }
        file = join(root, 'index.html');
      }
      const infoFinal = await stat(file);
      res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream',
        'Content-Length': infoFinal.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      if (req.method === 'HEAD') { res.end(); return; }
      createReadStream(file).on('error', () => res.destroy()).pipe(res);
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('upgrade', (req, socket, head) => {
    if (!(req.url || '').startsWith('/socket.io/')) { socket.destroy(); return; }
    const upstream = request({ hostname: '127.0.0.1', port: apiPort, path: req.url,
      headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } });
    upstream.on('upgrade', (response, remote, remoteHead) => {
      socket.write(`HTTP/1.1 ${response.statusCode} Switching Protocols\r\n`);
      for (const [key, value] of Object.entries(response.headers)) {
        if (value !== undefined) socket.write(`${key}: ${Array.isArray(value) ? value.join(', ') : value}\r\n`);
      }
      socket.write('\r\n');
      if (remoteHead.length) socket.write(remoteHead);
      if (head.length) remote.write(head);
      remote.on('error', () => socket.destroy());
      socket.on('error', () => remote.destroy());
      socket.on('close', () => remote.destroy());
      remote.on('close', () => socket.destroy());
      remote.pipe(socket); socket.pipe(remote);
    });
    upstream.on('response', (response) => { response.resume(); socket.destroy(); });
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
    upstream.end();
  });
  await new Promise<void>((accept, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => { server.removeListener('error', reject); accept(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('桌面页面服务未能绑定本地端口');
  return { url: `http://127.0.0.1:${address.port}`, close: () => { for (const socket of sockets) socket.destroy(); server.close(); } };
}
