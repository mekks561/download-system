// Conservative module-level reachability audit. Barrel exports and type-only
// imports count as edges: an unreachable file is a review candidate, not proof
// that every export in a reachable file is used. Run from any directory.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../apps/web/', import.meta.url));
const sourceRoot = path.join(root, 'src');
const relative = (file) => path.relative(root, file).replaceAll('\\', '/');
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const file = path.join(dir, entry.name);
  return entry.isDirectory() ? walk(file) : [file];
});
const files = walk(sourceRoot).filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !file.endsWith('.d.ts'));
const configPath = path.join(root, 'tsconfig.json');
const config = ts.readConfigFile(configPath, ts.sys.readFile);
if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
if (parsed.errors.length) throw new Error(parsed.errors.map((e) => ts.flattenDiagnosticMessageText(e.messageText, '\n')).join('\n'));
const cache = ts.createModuleResolutionCache(root, (file) => file, parsed.options);
const graph = new Map();
const externalByFile = new Map();
const unresolved = [];
const computedImports = [];
const packageName = (specifier) => specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
const configs = fs.readdirSync(root).filter((name) => /(?:config|\.setup)\.[cm]?[jt]s$/.test(name)).map((name) => path.join(root, name));

for (const file of [...files, ...configs]) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const edges = new Set();
  const external = new Set();
  const add = (specifier) => {
    if (!specifier.startsWith('.') && !specifier.startsWith('@/')) external.add(packageName(specifier));
    if (/\.(css|scss|sass|less|svg|png|jpe?g|ico|woff2?)(\?.*)?$/.test(specifier)) return;
    const resolved = ts.resolveModuleName(specifier, file, parsed.options, ts.sys, cache).resolvedModule;
    if (resolved) edges.add(path.normalize(resolved.resolvedFileName));
    else if (specifier.startsWith('.') || specifier.startsWith('@/')) unresolved.push({ file: relative(file), specifier });
  };
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) add(node.moduleSpecifier.text);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) add(node.argument.literal.text);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument)) add(argument.text);
      else computedImports.push({ file: relative(file), expression: node.getText(source) });
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.getText(source) === 'import.meta.glob') computedImports.push({ file: relative(file), expression: node.getText(source) });
    // Vite workers are loaded through new URL(..., import.meta.url).
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL' && node.arguments?.length === 2 && node.arguments[1].getText(source) === 'import.meta.url') {
      const argument = node.arguments[0];
      if (ts.isStringLiteralLike(argument)) {
        if (/\.[cm]?[jt]sx?$/.test(argument.text)) add(argument.text);
      } else computedImports.push({ file: relative(file), expression: node.getText(source) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  graph.set(path.normalize(file), edges);
  externalByFile.set(path.normalize(file), external);
}

const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const entries = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/g)].map((match) => path.resolve(root, match[1].replace(/^\//, '')));
if (!entries.length || entries.some((file) => !graph.has(file))) throw new Error('HTML entry point is missing or not in the source graph.');
const reachable = (roots) => {
  const visited = new Set();
  const pending = [...roots];
  while (pending.length) {
    const file = pending.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    pending.push(...(graph.get(file) ?? []));
  }
  return visited;
};
const runtime = reachable(entries);
const testRoots = files.filter((file) => /(?:[\\/]__tests__[\\/]|\.(?:test|spec)\.[jt]sx?$|[\\/]setupTests\.[jt]s$)/.test(file));
const tests = reachable(testRoots);
const declarations = walk(sourceRoot).filter((file) => file.endsWith('.d.ts'));
const dormant = files.filter((file) => !runtime.has(file) && !tests.has(file));
const testOnly = files.filter((file) => !runtime.has(file) && tests.has(file) && !testRoots.includes(file));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const importedPackages = new Set([...externalByFile.values()].flatMap((values) => [...values]));
// CSS can consume packages without a JavaScript import (for example Tailwind).
for (const file of walk(sourceRoot).filter((file) => /\.(css|scss|sass|less)$/.test(file))) {
  const css = fs.readFileSync(file, 'utf8');
  for (const match of css.matchAll(/@(?:import|plugin|config)\s+(?:url\(\s*)?["']([^"']+)["']/g)) {
    if (!match[1].startsWith('.') && !match[1].startsWith('/') && !match[1].includes(':')) importedPackages.add(packageName(match[1]));
  }
}
const dependencyCandidates = Object.keys(manifest.dependencies).filter((name) => !name.startsWith('@types/') && !importedPackages.has(name));

// Compare literal sidebar targets to declared application routes. Other forms
// of navigation are outside this narrow check and need manual review.
const app = fs.readFileSync(path.join(sourceRoot, 'App.tsx'), 'utf8');
const sidebar = fs.readFileSync(path.join(sourceRoot, 'components/layout/Sidebar.tsx'), 'utf8');
const routes = [...app.matchAll(/<Route\s+path="([^"]+)"/g)].map((match) => match[1]);
const sidebarTargets = [...sidebar.matchAll(/\bpath:\s*'([^']+)'/g)].map((match) => match[1]);
const missingSidebarRoutes = sidebarTargets.filter((target) => !routes.includes(target));
const result = {
  entries: entries.map(relative),
  sourceModules: files.length,
  runtimeReachable: files.filter((file) => runtime.has(file)).length,
  testOnly: testOnly.map(relative).sort(),
  testRoots: testRoots.map(relative).sort(),
  ambientDeclarations: declarations.map(relative).sort(),
  unreachableCandidates: dormant.map(relative).sort(),
  dependencyCandidates: dependencyCandidates.sort(),
  unresolvedLocalImports: unresolved,
  computedImports,
  routes,
  sidebarTargets,
  missingSidebarRoutes,
};
console.log(JSON.stringify(result, null, 2));
if (unresolved.length || missingSidebarRoutes.length || computedImports.length || dormant.length || dependencyCandidates.length) process.exitCode = 1;
