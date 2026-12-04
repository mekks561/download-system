import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { assertWindowsExecutable, checkPackageResources } from './package-checks.mjs';

function fixture(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'dm-package-check-'));
  const root = join(workspace, 'desktop');
  mkdirSync(root);
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const write = (name, content) => { const file = join(root, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content); return file; };
  const executable = Buffer.alloc(4096); executable.write('MZ'); executable.writeUInt32LE(128, 60); executable.write('PE\0\0', 128);
  executable.writeUInt16LE(0x8664, 132);
  return { root, write, executable };
}

test('rejects the old MariaDB placeholder and large text impostors', (t) => {
  const { root, write } = fixture(t);
  const file = write('mariadbd.exe', 'Mock MariaDB Binary');
  assert.throws(() => assertWindowsExecutable(file), /占位/);
  write('mariadbd.exe', Buffer.alloc(8192));
  assert.throws(() => assertWindowsExecutable(file), /无效/);
  assert.throws(() => checkPackageResources(root), /可执行文件/);
});

test('requires the initializer and complete MariaDB distribution', (t) => {
  const { root, write, executable } = fixture(t);
  write('bin/win32/bin/mariadbd.exe', executable);
  assert.throws(() => checkPackageResources(root), /初始化工具/);
  write('bin/win32/bin/mariadb-install-db.exe', executable);
  assert.throws(() => checkPackageResources(root), /share/);
});

test('requires staged Node, Prisma, preload and renderer resources', (t) => {
  const { root, write, executable } = fixture(t);
  for (const file of ['bin/win32/mariadbd.exe', 'bin/win32/mysql_install_db.exe', 'dist-runtime/node.exe']) write(file, executable);
  mkdirSync(join(root, 'bin/win32/share'));
  assert.throws(() => checkPackageResources(root), /API 运行依赖/);
  for (const file of ['dist/src/server.js', 'node_modules/@prisma/client/package.json', 'node_modules/prisma/build/index.js', 'prisma/schema.prisma']) write(`dist-runtime/api/${file}`, 'fixture');
  write('dist-runtime/runtime.json', JSON.stringify({ ready: true, platform: 'win32', arch: 'x64' }));
  assert.throws(() => checkPackageResources(root), /桌面构建产物/);
  for (const file of ['out/main/index.js', 'out/preload/index.cjs', 'out/renderer/index.html', '../web/build/index.html', '../gm-admin/build/index.html']) write(file, 'fixture');
  assert.doesNotThrow(() => checkPackageResources(root));
});
