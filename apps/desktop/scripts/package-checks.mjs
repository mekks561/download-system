import { existsSync, openSync, readSync, readFileSync, closeSync, statSync } from 'node:fs';
import { join } from 'node:path';

export function assertWindowsExecutable(file, machine) {
  if (!existsSync(file) || statSync(file).size < 4096) {
    throw new Error(`缺少真实的 Windows 可执行文件（不允许占位文件）：${file}`);
  }
  const fd = openSync(file, 'r');
  try {
    const header = Buffer.alloc(64);
    readSync(fd, header, 0, header.length, 0);
    if (header.toString('ascii', 0, 2) !== 'MZ') throw new Error(`无效的 Windows 可执行文件：${file}`);
    const pe = Buffer.alloc(6);
    const offset = header.readUInt32LE(60);
    if (offset < 64 || offset > statSync(file).size - 6) throw new Error(`无效的 PE 文件头：${file}`);
    readSync(fd, pe, 0, 6, offset);
    if (!pe.subarray(0, 4).equals(Buffer.from([80, 69, 0, 0]))) throw new Error(`无效的 PE 签名：${file}`);
    if (machine !== undefined && pe.readUInt16LE(4) !== machine) throw new Error(`可执行文件架构不匹配：${file}`);
  } finally { closeSync(fd); }
}

export function checkPackageResources(desktopRoot) {
  const dbRoot = join(desktopRoot, 'bin', 'win32');
  const dbBin = existsSync(join(dbRoot, 'bin', 'mariadbd.exe')) ? join(dbRoot, 'bin') : dbRoot;
  assertWindowsExecutable(join(dbBin, 'mariadbd.exe'), 0x8664);
  const initializer = ['mariadb-install-db.exe', 'mysql_install_db.exe'].map((name) => join(dbBin, name)).find(existsSync);
  if (!initializer) throw new Error('MariaDB 分发缺少初始化工具 mariadb-install-db.exe / mysql_install_db.exe');
  assertWindowsExecutable(initializer, 0x8664);
  if (!existsSync(join(dbRoot, 'share'))) throw new Error('MariaDB 分发不完整：缺少 share 目录，请放入完整官方分发');
  const runtime = join(desktopRoot, 'dist-runtime');
  assertWindowsExecutable(join(runtime, 'node.exe'), 0x8664);
  for (const file of ['dist/src/server.js', 'node_modules/@prisma/client/package.json', 'node_modules/prisma/build/index.js', 'prisma/schema.prisma']) {
    if (!existsSync(join(runtime, 'api', file))) throw new Error(`API 运行依赖未准备：${file}；请先运行 pnpm --filter desktop prepare:runtime`);
  }
  const metadata = existsSync(join(runtime, 'runtime.json')) ? JSON.parse(readFileSync(join(runtime, 'runtime.json'), 'utf8')) : {};
  if (metadata.ready !== true || metadata.platform !== 'win32' || metadata.arch !== 'x64') throw new Error('API 运行目录未完成 Windows x64 隔离验证，请重新准备运行依赖');
  for (const file of ['out/main/index.js', 'out/preload/index.cjs', 'out/renderer/index.html']) {
    if (!existsSync(join(desktopRoot, file))) throw new Error(`桌面构建产物缺失：${file}；请先运行 pnpm build`);
  }
  for (const name of ['web', 'gm-admin']) {
    if (!existsSync(join(desktopRoot, '..', name, 'build', 'index.html'))) throw new Error(`${name} 静态资源未构建`);
  }
}
