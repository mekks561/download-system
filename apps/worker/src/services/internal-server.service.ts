import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, statSync, mkdirSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parse } from 'node:url';
import ffmpeg from 'fluent-ffmpeg';
import AdmZip from 'adm-zip';
import { WorkerPluginHost } from '../plugins/WorkerPluginHost.js';
import { archiveFile, restoreArchivedFile, purgeArchivedFile } from './file-archive.js';
import { purgeDownloadFiles } from './file-purge.js';
import { getInternalSecret } from '../config/internal-secret.js';

/** 定长比较内部密钥，避免逐字符比较泄漏时序信息 */
function secretMatches(provided: string | string[] | undefined, expected: string): boolean {
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on('error', reject);
  });
}

export class InternalServerService {
  private server: http.Server | null = null;
  private port: number;
  private downloadRoot: string;
  private internalSecret: string;
  private pluginHost: WorkerPluginHost;

  constructor(port: number = 5002, pluginHost?: WorkerPluginHost) {
    this.port = port;
    this.internalSecret = getInternalSecret();
    
    const configured = process.env.DM_DOWNLOAD_ROOT?.trim();
    this.downloadRoot = resolve(configured && configured.length > 0 ? configured : join(process.cwd(), 'downloads'));

    this.pluginHost = pluginHost || new WorkerPluginHost({
      pluginsDir: process.env.PLUGINS_DIR?.trim() || join(process.cwd(), 'plugins')
    });
  }

  async start() {
    await this.pluginHost.init();

    this.server = http.createServer(async (req, res) => {
      const { pathname } = parse(req.url || '', true);
      
      // PSK Auth
      const secret = req.headers['x-internal-secret'];
      if (!secretMatches(secret, this.internalSecret)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden: Invalid secret');
        return;
      }

      if (pathname?.startsWith('/internal/stream/')) {
        const filename = decodeURIComponent(pathname.replace('/internal/stream/', ''));
        const filePath = join(this.downloadRoot, filename);

        if (!existsSync(filePath)) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not Found');
          return;
        }

        const stats = statSync(filePath);
        if (stats.isDirectory()) {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('Cannot stream directory');
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': stats.size,
          'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`
        });

        const readStream = createReadStream(filePath);
        readStream.pipe(res);
      } else if (pathname === '/internal/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', workerId: process.env.WORKER_ID }));
      } else if (pathname === '/internal/sync-plugin') {
        const pluginId = req.headers['x-plugin-id'] as string;
        if (!pluginId) {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('Missing X-Plugin-Id');
          return;
        }

        if (req.method === 'POST') {
          const chunks: Buffer[] = [];
          req.on('data', chunk => chunks.push(chunk));
          req.on('end', async () => {
            try {
              const buffer = Buffer.concat(chunks);
              const pluginDir = join(this.pluginHost.pluginsDir, pluginId);
              
              // 确保目录存在且为空
              mkdirSync(pluginDir, { recursive: true });
              
              const zip = new AdmZip(buffer);
              zip.extractAllTo(pluginDir, true);

              // 通知 PluginHost 加载/重新加载插件
              await this.pluginHost.loadPlugin(pluginId);

              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, message: `Plugin ${pluginId} synced` }));
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: message }));
            }
          });
        } else if (req.method === 'DELETE') {
          try {
            const pluginDir = join(this.pluginHost.pluginsDir, pluginId);
            await this.pluginHost.unloadPlugin(pluginId);
            if (existsSync(pluginDir)) {
              rmSync(pluginDir, { recursive: true, force: true });
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, message: `Plugin ${pluginId} uninstalled` }));
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: message }));
          }
        } else {
          res.writeHead(405);
          res.end();
        }
      } else if (pathname === '/internal/plugin-hook' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
          try {
            const { taskType, args } = JSON.parse(body);
            const result = await this.handlePluginHook(taskType, args);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: message }));
          }
        });
      } else if (pathname === '/internal/purge-file' && req.method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const filename = typeof body.filename === 'string' ? body.filename : '';
          if (!filename || basename(filename) !== filename || filename === '.' || filename === '..') {
            throw new Error(`非法文件名: ${filename}`);
          }
          // 同时清理最终文件与 .part：已完成任务没有引擎，只能靠这里兜底
          const result = purgeDownloadFiles(this.downloadRoot, filename);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, ...result }));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: message }));
        }
      } else if (pathname === '/internal/archive' && req.method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const filename = typeof body.filename === 'string' ? body.filename : '';
          const action = typeof body.action === 'string' ? body.action : '';
          const result = archiveFile(this.downloadRoot, filename, action);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, location: result.location }));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: message }));
        }
      } else if (pathname === '/internal/restore' && req.method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const filename = typeof body.filename === 'string' ? body.filename : '';
          const location = typeof body.location === 'string' ? body.location : undefined;
          restoreArchivedFile(this.downloadRoot, filename, location);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: message }));
        }
      } else if (pathname === '/internal/archive/purge' && req.method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const location = typeof body.location === 'string' ? body.location : '';
          purgeArchivedFile(this.downloadRoot, location);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: message }));
        }
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    return new Promise<void>((resolve) => {
      this.server?.listen(this.port, '0.0.0.0', () => {
        console.log(`[InternalServer] Listening on port ${this.port} (Internal Gateway)`);
        resolve();
      });
    });
  }

  private async handlePluginHook(taskType: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    console.log(`[InternalServer] Handling plugin hook: ${taskType}`);
    
    switch (taskType) {
      case 'VIDEO_PREVIEW': {
        const filename = String(args.filename ?? '');
        const taskId = String(args.taskId ?? '');
        const filePath = join(this.downloadRoot, filename);
        const outputDir = join(this.downloadRoot, '.previews', taskId);
        const outputPath = join(outputDir, 'thumb.jpg');

        if (!existsSync(filePath)) throw new Error(`文件不存在: ${filename}`);
        
        mkdirSync(outputDir, { recursive: true });

        return new Promise<Record<string, unknown>>((resolve, reject) => {
          ffmpeg(filePath)
            .screenshots({
              timestamps: ['10%'],
              filename: 'thumb.jpg',
              folder: outputDir,
              size: '320x?'
            })
            .on('end', () => {
              console.log(`[InternalServer] Preview generated for ${filename}`);
              resolve({ success: true, previewPath: outputPath });
            })
            .on('error', (err) => {
              console.error(`[InternalServer] FFMPEG error: ${err.message}`);
              reject(err);
            });
        });
      }
      case 'LIST_ARCHIVE': {
        const filename = String(args.filename ?? '');
        const filePath = join(this.downloadRoot, filename);
        if (!existsSync(filePath)) throw new Error(`文件不存在: ${filename}`);

        const zip = new AdmZip(filePath);
        const entries = zip.getEntries();
        const files = entries.map((entry) => ({
          path: entry.entryName,
          size: entry.header.size,
          isDirectory: entry.isDirectory
        }));

        return { success: true, files };
      }
      case 'RUN_PLUGIN_METHOD': {
        const pluginId = String(args.pluginId ?? '');
        const method = String(args.method ?? '');
        const methodArgs = Array.isArray(args.args) ? args.args : [];
        await this.pluginHost.invoke(pluginId, method, methodArgs);
        return { success: true };
      }
      default:
        throw new Error(`未知的任务类型: ${taskType}`);
    }
  }

  stop() {
    this.server?.close();
  }
}
