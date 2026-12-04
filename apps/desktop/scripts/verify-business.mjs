// Windows-only isolated acceptance harness. Never uses the development database.
// Requires the bundled MariaDB and an independently provisioned WSL Redis.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.platform, 'win32');
const desktop = fileURLToPath(new URL('..', import.meta.url));
const root = path.resolve(desktop, '../..');
const api = path.join(root, 'apps/api');
const require = createRequire(path.join(api, 'package.json'));
const { Redis } = require('ioredis');
const bin = path.join(desktop, 'bin/win32/bin');
const dbRoot = path.dirname(bin);
for (const name of ['mariadbd.exe', 'mariadb-install-db.exe', 'mariadb-admin.exe']) assert.ok(existsSync(path.join(bin, name)), `Missing ${name}`);
const base = path.join(desktop, 'dist-downloads');
mkdirSync(base, { recursive: true });
const workspace = mkdtempSync(path.join(base, 'business acceptance-'));
const statePath = path.join(workspace, 'state.json');
const log = path.join(workspace, 'harness.log');
const children = new Set();
const bridges = new Set();
let db;
let redis;
let gateway;
let closing = false;

function launch(command, args, options = {}) {
  const child = spawn(command, args, { windowsHide: true, ...options });
  children.add(child);
  child.once('close', () => children.delete(child));
  child.stdout?.on('data', (chunk) => appendFileSync(log, chunk));
  child.stderr?.on('data', (chunk) => appendFileSync(log, chunk));
  return child;
}
function run(command, args, options = {}, timeout = 120_000) {
  return new Promise((resolve, reject) => {
    const child = launch(command, args, options);
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Timed out: ${path.basename(command)}`)); }, timeout);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(command)} exited ${code}; inspect ${log}`));
    });
  });
}
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}
async function waitFor(probe, label, timeout = 45_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { if (await probe()) return; } catch { /* retry while the owned service starts */ }
    if (db && db.exitCode !== null) throw new Error(`MariaDB exited ${db.exitCode}; inspect ${log}`);
    await delay(250);
  }
  throw new Error(`${label} readiness timed out; inspect ${log}`);
}
async function cleanup() {
  if (closing) return;
  closing = true;
  redis?.disconnect();
  if (db && db.exitCode === null) {
    try {
      await run(path.join(bin, 'mariadb-admin.exe'), ['--no-defaults', '--host=127.0.0.1', `--port=${state.dbPort}`, '--user=root', 'shutdown'], { cwd: dbRoot }, 15_000);
    } catch { db.kill(); }
  }
  for (const child of bridges) child.kill();
  for (const child of children) child.kill();
  gateway?.close();
  state.stoppedAt = new Date().toISOString();
  writeFileSync(statePath, JSON.stringify(state, null, 2));
}
const state = { workspace, statePath, pid: process.pid, startedAt: new Date().toISOString(), dbPort: 0, env: {}, test: null };
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void cleanup().finally(() => process.exit(0)); });

try {
  const configuredRedisUrl = process.env.DM_ACCEPTANCE_REDIS_URL?.trim();
  let redisUrl = configuredRedisUrl;
  if (!redisUrl) {
    // Docker Desktop's utility distribution does not forward its loopback port.
    // Each Windows loopback connection is bridged through WSL nc; Redis stays
    // bound to Linux loopback and is never exposed on a LAN interface.
    gateway = net.createServer((socket) => {
      const child = spawn('wsl.exe', ['-d', 'docker-desktop', '--', 'nc', '127.0.0.1', '16379'], { windowsHide: true });
      bridges.add(child);
      socket.pipe(child.stdin);
      child.stdout.pipe(socket);
      child.stderr.resume();
      child.stdin.on('error', () => socket.destroy());
      socket.on('error', () => child.kill());
      socket.once('close', () => child.kill());
      child.once('error', () => socket.destroy());
      child.once('close', () => { bridges.delete(child); socket.destroy(); });
    });
    await new Promise((resolve, reject) => { gateway.once('error', reject); gateway.listen(0, '127.0.0.1', resolve); });
    redisUrl = `redis://:dm-acceptance-local-20261202@127.0.0.1:${gateway.address().port}/0`;
  }
  redis = new Redis(redisUrl, { lazyConnect: true, connectTimeout: 10_000, retryStrategy: () => null });
  redis.on('error', () => {});
  await redis.connect();
  assert.equal(await redis.ping(), 'PONG');
  console.log('Authenticated real Redis PING passed through loopback gateway.');

  state.dbPort = await freePort();
  const env = {
    ...process.env, NODE_ENV: 'test', NODE_OPTIONS: '', NODE_PATH: '',
    DOTENV_CONFIG_PATH: path.join(workspace, 'no-development.env'),
    DATABASE_URL: `mysql://root@127.0.0.1:${state.dbPort}/dm_acceptance_test`, REDIS_URL: redisUrl,
    JWT_SECRET: randomBytes(32).toString('hex'), GM_JWT_SECRET: randomBytes(32).toString('hex'),
    CSRF_SECRET: randomBytes(32).toString('hex'), INTERNAL_SECRET: randomBytes(32).toString('hex'),
    DM_DOWNLOAD_ROOT: path.join(workspace, 'downloads'), UPLOAD_PATH: path.join(workspace, 'uploads'),
    PLUGINS_DIR: path.join(workspace, 'plugins'), ENABLE_AUTO_SCALER: 'false', DM_DOCKER_SCALING: 'false',
    DM_REQUIRE_INTEGRATION: 'true',
  };
  for (const name of ['DATABASE_URL', 'REDIS_URL', 'JWT_SECRET', 'GM_JWT_SECRET', 'CSRF_SECRET', 'INTERNAL_SECRET', 'DM_DOWNLOAD_ROOT', 'UPLOAD_PATH', 'PLUGINS_DIR', 'DOTENV_CONFIG_PATH', 'DM_REQUIRE_INTEGRATION', 'ENABLE_AUTO_SCALER', 'DM_DOCKER_SCALING']) state.env[name] = env[name];
  for (const directory of [env.DM_DOWNLOAD_ROOT, env.UPLOAD_PATH, env.PLUGINS_DIR]) mkdirSync(directory, { recursive: true });
  await run(path.join(bin, 'mariadb-install-db.exe'), [`--datadir=${path.join(workspace, 'data')}`], { cwd: dbRoot, env });
  db = launch(path.join(bin, 'mariadbd.exe'), ['--no-defaults', `--basedir=${dbRoot}`, `--datadir=${path.join(workspace, 'data')}`, `--port=${state.dbPort}`, '--skip-networking=0', '--bind-address=127.0.0.1', '--console'], { cwd: dbRoot, env });
  const mysql = require('mysql2/promise');
  await waitFor(async () => {
    const client = await mysql.createConnection({ host: '127.0.0.1', port: state.dbPort, user: 'root', connectTimeout: 500 });
    await client.end(); return true;
  }, 'MariaDB');
  await run(process.execPath, [path.join(api, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy', '--schema', path.join(api, 'prisma/schema.prisma')], { cwd: api, env });
  writeFileSync(statePath, JSON.stringify(state, null, 2));
  writeFileSync(path.join(base, 'acceptance-current.json'), JSON.stringify({ statePath }, null, 2));
  console.log(`Isolated migrated database ready. State: ${statePath}`);

  if (!process.argv.includes('--services-only')) {
    const output = path.join(workspace, 'api-results.json');
    try {
      await run(process.execPath, [path.join(api, 'node_modules/vitest/vitest.mjs'), 'run', '--reporter=json', `--outputFile=${output}`], { cwd: api, env }, 240_000);
      const result = JSON.parse(readFileSync(output, 'utf8'));
      state.test = { passed: result.numPassedTests, failed: result.numFailedTests, skipped: result.numPendingTests, success: result.success };
      assert.equal(result.numPendingTests, 0, 'Integration acceptance must not silently skip tests.');
      assert.equal(result.success, true);
      console.log(`API acceptance: ${JSON.stringify(state.test)}`);
    } catch (error) {
      state.test = { error: String(error), output };
      console.error(String(error));
      process.exitCode = 1;
    }
    writeFileSync(statePath, JSON.stringify(state, null, 2));
  }
  if (process.argv.includes('--keep')) {
    console.log(`Services retained for desktop verification. Create ${path.join(workspace, 'STOP')} to stop owned Windows services.`);
    const deadline = Date.now() + 45 * 60_000;
    while (!existsSync(path.join(workspace, 'STOP')) && Date.now() < deadline) await delay(1000);
  }
} finally {
  await cleanup();
}
