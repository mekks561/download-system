import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from './logger.js';
import { getMariaDBBinPath, getMariaDBDataPath } from './db-paths.js';
import { assertPortAvailable, probePort, waitForChildReady } from './readiness.js';

let dbProcess: ChildProcess | null = null;

function getTools() {
  const root = getMariaDBBinPath();
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const bin = fs.existsSync(path.join(root, 'bin', `mariadbd${suffix}`)) ? path.join(root, 'bin') : root;
  const daemon = path.join(bin, `mariadbd${suffix}`);
  if (!fs.existsSync(daemon) || fs.statSync(daemon).size < 4096) {
    throw new Error('安装包缺少真实的 MariaDB 二进制文件，无法启动本地数据库；请安装完整发布包或配置外部 DATABASE_URL');
  }
  const initializer = [`mariadb-install-db${suffix}`, `mysql_install_db${suffix}`]
    .map((name) => path.join(bin, name)).find((file) => fs.existsSync(file));
  if (!initializer) throw new Error('MariaDB 分发缺少数据库初始化工具，请使用完整发布包');
  return { root, bin, daemon, initializer };
}

export async function initDatabase(): Promise<void> {
  const tools = getTools();
  const dataPath = getMariaDBDataPath();
  if (fs.existsSync(path.join(dataPath, 'mysql'))) return;
  if (fs.existsSync(dataPath) && fs.readdirSync(dataPath).length > 0) {
    throw new Error('数据库目录存在未完成的初始化数据，请备份后检查 db-data，程序不会覆盖已有数据');
  }
  fs.mkdirSync(dataPath, { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const child = spawn(tools.initializer, [`--datadir=${dataPath}`], { cwd: tools.root, windowsHide: true });
    const timer = setTimeout(() => { child.kill(); reject(new Error('MariaDB 初始化超时，请检查日志和 db-data')); }, 60_000);
    child.stdout?.on('data', (data: Buffer) => logger.info(`[DB-Init] ${data}`));
    child.stderr?.on('data', (data: Buffer) => logger.warn(`[DB-Init] ${data}`));
    child.once('error', () => { clearTimeout(timer); reject(new Error('MariaDB 初始化工具无法执行，请检查完整分发及运行库')); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && fs.existsSync(path.join(dataPath, 'mysql'))) resolve();
      else reject(new Error(`MariaDB 初始化失败（退出码 ${code}），请检查日志`));
    });
  });
}

export async function startDbProcess(): Promise<void> {
  // An explicitly configured database belongs to the operator, never to this app.
  if (process.env.DATABASE_URL || dbProcess) return;
  await assertPortAvailable(3307);
  await initDatabase();
  const tools = getTools();
  const child = spawn(tools.daemon, [
    '--no-defaults', `--basedir=${tools.root}`, `--datadir=${getMariaDBDataPath()}`,
    '--port=3307', '--skip-networking=0', '--bind-address=127.0.0.1', '--console',
  ], { cwd: tools.root, windowsHide: true });
  dbProcess = child;
  child.stdout?.on('data', (data: Buffer) => logger.info(`[DB] ${data.toString().trim()}`));
  child.stderr?.on('data', (data: Buffer) => logger.warn(`[DB] ${data.toString().trim()}`));
  child.on('error', () => logger.error('MariaDB 进程无法启动，请检查运行库和日志'));
  child.once('exit', () => { if (dbProcess === child) dbProcess = null; });
  await waitForChildReady(child, 'MariaDB', () => probePort(3307));
}

export function stopDbProcess(): void {
  dbProcess?.kill();
  dbProcess = null;
}
