import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyProductionDependencies, copyRuntimeDirectory } from './runtime-copy.mjs';
import { verifyRuntime } from './verify-runtime.mjs';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const root = resolve(desktop, '../..');
const runtime = join(desktop, 'dist-runtime');
const target = join(runtime, 'api');
const api = join(runtime, `api-stage-${randomUUID()}`);
function run(args, cwd = root) {
  const result = spawnSync(join(runtime, 'node.exe'), args, { cwd, stdio: 'inherit', windowsHide: true, env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' } });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`运行依赖准备失败（退出码 ${result.status}）`);
}

if (process.platform !== 'win32') throw new Error('请在 Windows 上准备 Windows 桌面运行依赖');
if (existsSync(target) && readdirSync(target).length === 0) rmdirSync(target);
if (existsSync(target)) throw new Error(`目标已存在：${target}。请将旧目录移走后重新准备，避免混入旧依赖`);
if (!existsSync(join(root, 'apps/api/dist/src/server.js'))) throw new Error('请先运行 pnpm build');
mkdirSync(runtime, { recursive: true });
mkdirSync(api);
copyFileSync(join(root, 'apps/api/package.json'), join(api, 'package.json'));
let copied = 0;
const packageCount = copyProductionDependencies(join(root, 'apps/api'), api, (_source, destination) => {
  if (++copied % 20 === 0) console.log(`已复制 ${copied} 个依赖，当前：${JSON.parse(readFileSync(join(destination, 'package.json'), 'utf8')).name}`);
});
console.log('生产依赖复制完成，正在复制编译产物');
copyRuntimeDirectory(join(root, 'apps/api/dist'), join(api, 'dist'));
copyRuntimeDirectory(join(root, 'apps/api/prisma'), join(api, 'prisma'));
copyFileSync(join(root, 'apps/api/openapi.json'), join(api, 'openapi.json'));

const sourceRequire = createRequire(join(root, 'apps/api/package.json'));
const stagedRequire = createRequire(join(api, 'package.json'));
// Workspace manifests deliberately point to TS during development. Rewrite only the isolated runtime.
for (const name of ['shared', 'engine', 'plugin-sdk']) {
  const packageRoot = join(api, 'node_modules', '@dm', name);
  copyRuntimeDirectory(join(root, 'packages', name, 'dist'), join(packageRoot, 'dist'));
  const manifestFile = join(packageRoot, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  const rewrite = (value) => {
    if (typeof value === 'string') return value.replace(/^(\.\/)?src\//, './dist/').replace(/\.ts$/, '.js');
    if (Array.isArray(value)) return value.map(rewrite);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewrite(item)]));
    return value;
  };
  for (const key of ['main', 'exports']) if (manifest[key]) manifest[key] = rewrite(manifest[key]);
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
}

const clientRequire = createRequire(sourceRequire.resolve('@prisma/client/package.json'));
const generatedClient = dirname(clientRequire.resolve('.prisma/client/package.json'));
copyRuntimeDirectory(generatedClient, join(api, 'node_modules/.prisma/client'));
copyFileSync(process.execPath, join(runtime, 'node.exe'));
writeFileSync(join(runtime, 'runtime.json'), JSON.stringify({ ready: false, node: process.version, platform: process.platform, arch: process.arch }, null, 2));
// Run from the deployment root: no TS loader, pnpm, or system Node lookup.
run([stagedRequire.resolve('prisma/build/index.js'), '--version'], api);
verifyRuntime(runtime, api);
renameSync(api, target);
console.log(`已复制 ${packageCount} 个生产依赖目录（无指向工作区的软链接）`);
console.log(`已准备独立 API 运行依赖：${runtime}`);
