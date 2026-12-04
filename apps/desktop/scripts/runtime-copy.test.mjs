import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync, lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyProductionDependencies } from './runtime-copy.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dm-runtime-copy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const writePackage = (directory, manifest, code = '') => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ main: 'index.cjs', ...manifest }));
    writeFileSync(join(directory, 'index.cjs'), code);
  };
  return { root, writePackage };
}

test('isolates production dependencies, version conflicts and cycles without symlinks', (t) => {
  const { root, writePackage } = fixture(t);
  const source = join(root, 'source'); const target = join(root, 'target');
  writePackage(source, { name: 'api', dependencies: { a: '*', shared: '*' }, devDependencies: { 'dev-only': '*' } });
  writePackage(join(source, 'node_modules/a'), { name: 'a', dependencies: { shared: '*' } }, "module.exports = require('shared');");
  writePackage(join(source, 'node_modules/shared'), { name: 'shared', version: '2.0.0' }, "module.exports = 'v2';");
  writePackage(join(source, 'node_modules/a/node_modules/shared'), { name: 'shared', version: '1.0.0', dependencies: { a: '*' } }, "module.exports = 'v1';");
  writePackage(join(source, 'node_modules/dev-only'), { name: 'dev-only' });
  mkdirSync(target);
  writeFileSync(join(target, 'package.json'), '{}');
  assert.equal(copyProductionDependencies(source, target), 3);
  const require = createRequire(join(target, 'package.json'));
  assert.equal(require('a'), 'v1');
  assert.equal(require('shared'), 'v2');
  assert.equal(existsSync(join(target, 'node_modules/dev-only')), false);
  const check = (folder) => { for (const entry of readdirSync(folder)) { const file = join(folder, entry); assert.equal(lstatSync(file).isSymbolicLink(), false); if (lstatSync(file).isDirectory()) check(file); } };
  check(target);
});

test('skips unavailable optional dependencies and rejects missing required packages', (t) => {
  const { root, writePackage } = fixture(t);
  writePackage(root, { name: 'api', optionalDependencies: { absent: '*' } });
  assert.equal(copyProductionDependencies(root, join(root, 'out')), 0);
  writePackage(root, { name: 'api', dependencies: { absent: '*' } });
  assert.throws(() => copyProductionDependencies(root, join(root, 'out')), /缺少已安装的生产依赖/);
});
