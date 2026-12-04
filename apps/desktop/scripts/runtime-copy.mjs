import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

function copyPackageTree(source, destination, root, ancestors = new Set()) {
  const real = realpathSync(source);
  const info = statSync(real);
  if (!info.isDirectory()) { copyFileSync(real, destination); return; }
  if (ancestors.has(real)) throw new Error(`依赖目录存在循环链接：${source}`);
  const next = new Set(ancestors); next.add(real);
  mkdirSync(destination, { recursive: true });
  for (const name of readdirSync(real)) {
    const file = join(source, name);
    if (['node_modules', '.git', '.env'].includes(relative(root, file).split(/[\\/]/)[0])) continue;
    copyPackageTree(file, join(destination, name), root, next);
  }
}

export function copyRuntimeDirectory(source, destination) {
  copyPackageTree(source, destination, source);
}

function resolveInstalledPackage(requester, name) {
  for (let current = requester; ; current = dirname(current)) {
    const candidate = join(current, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    if (dirname(current) === current) return undefined;
  }
}

/** Copy the installed production graph with Node's nearest-package resolution.
 * No junctions, workspace links, install scripts, package downloads or dev-only dependencies.
 */
export function copyProductionDependencies(source, destination, transform = () => {}) {
  const root = { directory: join(destination, 'node_modules'), entries: new Map(), parent: null };
  const tasks = [];
  function installDependencies(from, context) {
    const manifest = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8'));
    const dependencies = { ...manifest.peerDependencies, ...manifest.dependencies, ...manifest.optionalDependencies };
    for (const name of Object.keys(dependencies)) {
      const resolved = resolveInstalledPackage(from, name);
      if (!resolved) {
        if (name in (manifest.optionalDependencies || {}) || manifest.peerDependenciesMeta?.[name]?.optional) continue;
        throw new Error(`缺少已安装的生产依赖 ${manifest.name} → ${name}；请先 pnpm install --frozen-lockfile`);
      }
      let existing;
      for (let scope = context; scope; scope = scope.parent) {
        if (scope.entries.has(name)) { existing = scope.entries.get(name); break; }
      }
      if (existing?.source === resolved) continue;
      const targetScope = existing ? context : root;
      const target = join(targetScope.directory, name);
      targetScope.entries.set(name, { source: resolved, target });
      tasks.push({ source: resolved, target, parent: targetScope });
    }
  }
  installDependencies(source, root);
  for (let index = 0; index < tasks.length; index++) {
    const task = tasks[index];
    mkdirSync(dirname(task.target), { recursive: true });
    copyPackageTree(task.source, task.target, task.source);
    transform(task.source, task.target);
    const context = { directory: join(task.target, 'node_modules'), entries: new Map(), parent: task.parent };
    installDependencies(task.source, context);
  }
  return tasks.length;
}
