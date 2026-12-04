import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function verifyRuntime(runtime, api = join(runtime, 'api')) {
  const result = spawnSync(join(runtime, 'node.exe'), ['--input-type=module', '-e', `
    await import('@dm/shared');
    await import('@dm/engine');
    await import('@dm/plugin-sdk');
    const { PrismaClient } = await import('@prisma/client');
    new PrismaClient();
    await import('./dist/src/app.js');
    console.log('Bundled Node: full API module graph loaded without a TS loader');
    process.exit(0);
  `], {
    cwd: api, stdio: 'inherit', windowsHide: true, timeout: 30_000,
    // Import-only smoke: never connect to a configured production database or Redis.
    env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '', NODE_ENV: 'test',
      DATABASE_URL: 'mysql://smoke:smoke@127.0.0.1:1/smoke', REDIS_URL: 'redis://127.0.0.1:1',
      ENABLE_AUTO_SCALER: 'false' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`独立 API 模块加载失败（退出码 ${result.status}）`);
  writeFileSync(join(runtime, 'runtime.json'), JSON.stringify({ ready: true, node: process.version, platform: process.platform, arch: process.arch }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyRuntime(fileURLToPath(new URL('../dist-runtime', import.meta.url)));
}
