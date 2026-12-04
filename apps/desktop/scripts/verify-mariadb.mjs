import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { assertWindowsExecutable, checkPackageResources } from './package-checks.mjs';

if (process.platform !== 'win32') throw new Error('Run the MariaDB smoke check on Windows x64.');
const desktop = fileURLToPath(new URL('..', import.meta.url));
const packaged = process.argv.includes('--packaged');
if (!packaged) checkPackageResources(desktop);
const resources = join(desktop, 'dist-final-v3-stable', 'win-unpacked', 'resources');
const runtime = packaged ? join(resources, 'runtime') : join(desktop, 'dist-runtime');
const api = join(runtime, 'api');
const dbRoot = packaged ? join(resources, 'mariadb-bin') : join(desktop, 'bin', 'win32');
const bin = existsSync(join(dbRoot, 'bin', 'mariadbd.exe')) ? join(dbRoot, 'bin') : dbRoot;
const initializer = ['mariadb-install-db.exe', 'mysql_install_db.exe'].map((name) => join(bin, name)).find(existsSync);
for (const file of [join(runtime, 'node.exe'), join(bin, 'mariadbd.exe'), initializer]) {
  if (!file) throw new Error('MariaDB initializer is missing.');
  assertWindowsExecutable(file, 0x8664);
}
const workspace = mkdtempSync(join(desktop, 'dist-downloads', 'verify-db space-'));
const data = join(workspace, 'data');
const log = join(workspace, 'mariadb.log');
console.log(`Isolated smoke data and logs: ${workspace}`);
console.log(`Runtime under test: ${runtime}`);

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, ...options });
    child.stdout?.on('data', (chunk) => appendFileSync(log, chunk));
    child.stderr?.on('data', (chunk) => appendFileSync(log, chunk));
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Timed out: ${command}`)); }, 90_000);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`Command exited with ${code}: ${command}; inspect ${log}`));
    });
  });
}

const port = await new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    server.close((error) => error ? reject(error) : resolve(address.port));
  });
});
const env = {
  ...process.env, NODE_OPTIONS: '', NODE_PATH: '',
  DATABASE_URL: `mysql://root@127.0.0.1:${port}/desktop_smoke`,
  PATH: join(process.env.SystemRoot || 'C:\\Windows', 'System32'),
};
let daemon;
let daemonError;
async function start() {
  daemonError = undefined;
  daemon = spawn(join(bin, 'mariadbd.exe'), [
    '--no-defaults', `--basedir=${dbRoot}`, `--datadir=${data}`,
    `--port=${port}`, '--skip-networking=0', '--bind-address=127.0.0.1', '--console',
  ], { cwd: dbRoot, env, windowsHide: true });
  daemon.on('error', (error) => { daemonError = error; });
  daemon.stdout?.on('data', (chunk) => appendFileSync(log, chunk));
  daemon.stderr?.on('data', (chunk) => appendFileSync(log, chunk));
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (daemonError) throw daemonError;
    if (daemon.exitCode !== null) throw new Error(`MariaDB exited before readiness; inspect ${log}`);
    const ready = await new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      const finish = (value) => { socket.destroy(); resolve(value); };
      socket.setTimeout(500);
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
      socket.once('timeout', () => finish(false));
    });
    if (ready) return;
    await delay(200);
  }
  throw new Error(`MariaDB readiness timed out; inspect ${log}`);
}
async function stop() {
  if (!daemon || daemon.exitCode !== null || daemonError) return;
  const child = daemon;
  const closed = new Promise((resolve) => child.once('close', resolve));
  try {
    await run(join(bin, 'mariadb-admin.exe'), [
      '--no-defaults', '--host=127.0.0.1', `--port=${port}`, '--user=root', 'shutdown',
    ], { cwd: dbRoot, env });
  } finally {
    let timer;
    try {
      await Promise.race([closed, new Promise((resolve) => {
        timer = setTimeout(() => { child.kill(); closed.then(resolve); }, 10_000);
      })]);
    } finally { clearTimeout(timer); }
    daemon = undefined;
  }
}

const require = createRequire(join(api, 'package.json'));
const { PrismaClient } = require('@prisma/client');
let client;
try {
  await run(initializer, [`--datadir=${data}`], { cwd: dbRoot, env });
  console.log('Real MariaDB initialization passed.');
  await start();
  await run(join(runtime, 'node.exe'), [
    join(api, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy', '--schema', join(api, 'prisma/schema.prisma'),
  ], { cwd: api, env });
  client = new PrismaClient({ datasources: { db: { url: env.DATABASE_URL } } });
  const migrations = await client.$queryRawUnsafe('SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL');
  const expected = readdirSync(join(api, 'prisma/migrations'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  assert.deepEqual(migrations.map((row) => row.migration_name).sort(), expected);
  const user = await client.user.create({ data: { username: 'desktop_smoke', email: 'desktop_smoke@example.invalid', password: 'isolated-smoke-fixture' } });
  await client.$disconnect(); client = undefined;
  await stop();
  await start();
  client = new PrismaClient({ datasources: { db: { url: env.DATABASE_URL } } });
  assert.equal((await client.user.findUniqueOrThrow({ where: { id: user.id } })).username, 'desktop_smoke');
  console.log(`Passed ${expected.length} migrations, Prisma create/read, and database restart persistence using bundled Node.`);
} finally {
  try { await client?.$disconnect(); } finally { await stop(); }
}
