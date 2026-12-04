import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { logger } from './logger.js';
import { config } from './config.js';
import { assertPortAvailable, probeApi, waitForChildReady } from './readiness.js';
import { createRuntimeEnvironment } from './runtime-environment.js';

let apiProcess: ChildProcess | null = null;
let preparation: ChildProcess | null = null;

async function runPreparation(node: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, label: string) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(node, args, { cwd, env, windowsHide: true });
    preparation = child;
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${label} 超时，请检查日志`)); }, 90_000);
    // Database tools can echo connection strings. Keep their output out of the desktop log.
    child.stdout?.resume();
    child.stderr?.resume();
    child.once('error', () => { clearTimeout(timer); preparation = null; reject(new Error(`${label} 无法启动，请检查安装包运行依赖`)); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (preparation === child) preparation = null;
      if (code === 0) resolve();
      else reject(new Error(`${label} 失败（退出码 ${code}），请检查 desktop.env 中的服务配置；已有数据库请先备份并检查迁移状态`));
    });
  });
}

export async function startApiProcess(): Promise<void> {
  if (apiProcess) return;
  await assertPortAvailable(config.api.port);
  const isDev = !app.isPackaged;
  let command: string;
  let args: string[];
  let cwd: string;
  let env: NodeJS.ProcessEnv;
  if (isDev) {
    command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
    args = ['--filter', 'api', 'dev'];
    cwd = path.resolve(app.getAppPath(), '../..');
    env = { ...process.env, PORT: String(config.api.port), HOST: '127.0.0.1' };
  } else {
    const runtime = path.join(process.resourcesPath, 'runtime');
    command = path.join(runtime, 'node.exe');
    const apiRoot = path.join(runtime, 'api');
    const entry = path.join(apiRoot, 'dist/src/server.js');
    const prisma = path.join(apiRoot, 'node_modules/prisma/build/index.js');
    if (![command, entry, prisma].every(existsSync)) throw new Error('API 运行依赖不完整，请重新安装完整发布包');
    cwd = path.join(app.getPath('userData'), 'api-data');
    mkdirSync(cwd, { recursive: true });
    env = createRuntimeEnvironment(app.getPath('userData'), config.api.port);
    copyFileSync(path.join(apiRoot, 'openapi.json'), path.join(cwd, 'openapi.json'));
    // Test actual Redis authentication rather than accepting a listening TCP port.
    await runPreparation(command, ['--input-type=module', '-e', "import { Redis } from 'ioredis'; const redis = new Redis(process.env.REDIS_URL, { lazyConnect: true, connectTimeout: 3000, retryStrategy: () => null }); redis.on('error', () => {}); try { await redis.connect(); if (await redis.ping() !== 'PONG') process.exitCode = 1; } catch { process.exitCode = 1; } finally { redis.disconnect(); }"], apiRoot, env, 'Redis 连接检查');
    await runPreparation(command, [prisma, 'migrate', 'deploy', '--schema', path.join(apiRoot, 'prisma/schema.prisma')], apiRoot, env, '数据库迁移');
    args = [entry];
  }
  const child = spawn(command, args, { cwd, env, shell: isDev && process.platform === 'win32', windowsHide: true });
  apiProcess = child;
  child.stdout?.on('data', (data: Buffer) => logger.info(`[API] ${data.toString().trim()}`));
  child.stderr?.on('data', (data: Buffer) => logger.error(`[API] ${data.toString().trim()}`));
  child.on('error', () => logger.error('API 进程无法启动，请检查运行依赖'));
  child.once('exit', () => { if (apiProcess === child) apiProcess = null; });
  try {
    await waitForChildReady(child, 'API', () => probeApi(config.api.port));
  } catch (error) {
    if (apiProcess === child) apiProcess = null;
    throw error;
  }
}

export function stopApiProcess(): void {
  preparation?.kill();
  preparation = null;
  apiProcess?.kill();
  apiProcess = null;
}
