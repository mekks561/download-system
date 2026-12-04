import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const secretNames = ['JWT_SECRET', 'GM_JWT_SECRET', 'INTERNAL_SECRET', 'CSRF_SECRET'] as const;

export function createRuntimeEnvironment(userData: string, port: number): NodeJS.ProcessEnv {
  if (!process.env.REDIS_URL) throw new Error(`桌面 API 需要 Redis。请在 ${join(userData, 'desktop.env')} 配置 REDIS_URL 后重启`);
  mkdirSync(userData, { recursive: true });
  const file = join(userData, 'runtime-secrets.json');
  let secrets: Record<string, string>;
  if (existsSync(file)) {
    secrets = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
    if (!secretNames.every((name) => typeof secrets[name] === 'string' && secrets[name].length >= 32)) {
      throw new Error('桌面密钥文件损坏，请从备份恢复 runtime-secrets.json');
    }
  } else {
    secrets = Object.fromEntries(secretNames.map((name) => [name, randomBytes(32).toString('hex')]));
    writeFileSync(file, JSON.stringify(secrets, null, 2), { mode: 0o600, flag: 'wx' });
  }
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production', PORT: String(port), HOST: '127.0.0.1' };
  for (const name of secretNames) env[name] = process.env[name] || secrets[name];
  env.DATABASE_URL ||= 'mysql://root@127.0.0.1:3307/download_manager';
  env.DM_DOWNLOAD_ROOT ||= join(userData, 'downloads');
  env.UPLOAD_PATH ||= join(userData, 'uploads');
  env.PLUGINS_DIR ||= join(userData, 'plugins');
  // Plugins persist their registry and disk monitoring stats the download root
  // before the first user operation. These paths must exist on a clean install.
  for (const directory of [env.DM_DOWNLOAD_ROOT, env.UPLOAD_PATH, env.PLUGINS_DIR]) {
    mkdirSync(directory, { recursive: true });
  }
  return env;
}
