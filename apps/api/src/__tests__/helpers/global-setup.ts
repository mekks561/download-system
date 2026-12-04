import 'dotenv/config';
import { Redis } from 'ioredis';
import { PrismaClient } from '@prisma/client';

/** A listening TCP port is not proof of a working authenticated Redis. */
async function probeRedis(url: string, timeoutMs = 1500): Promise<boolean> {
  const client = new Redis(url, {
    lazyConnect: true,
    connectTimeout: timeoutMs,
    commandTimeout: timeoutMs,
    retryStrategy: () => null,
    maxRetriesPerRequest: 0,
  });
  client.on('error', () => {});
  try {
    await client.connect();
    return await client.ping() === 'PONG';
  } catch {
    return false;
  } finally {
    client.disconnect();
  }
}

/**
 * 集成测试的全局探活。
 *
 * 在测试文件被收集（collection）之前跑一次数据库连通性检查，把结果通过
 * `provide('dbAvailable', ...)` 注入；测试文件用 helpers/db.ts 的
 * isDatabaseAvailable() 同步读取，从而能在 describe.skipIf() 里使用。
 *
 * 这样数据库不可用时会整组跳过集成测试，而不是在 beforeAll 抛错导致套件崩溃。
 */
export default async function globalSetup(ctx: { provide: (key: string, value: unknown) => void }) {
  const prisma = new PrismaClient();
  let dbAvailable = false;
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    // 连接失败：保持 false，集成测试将整组跳过
  } finally {
    await prisma.$disconnect().catch(() => {});
  }

  const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
  const redisAvailable = await probeRedis(redisUrl);

  if (process.env.DM_REQUIRE_INTEGRATION === 'true' && (!dbAvailable || !redisAvailable)) {
    throw new Error(`Required integration dependencies unavailable (database=${dbAvailable}, redis=${redisAvailable}); refusing to skip acceptance tests.`);
  }

  ctx.provide('dbAvailable', dbAvailable);
  ctx.provide('redisAvailable', redisAvailable);

  if (!dbAvailable) {
    console.warn(
      '[integration] 数据库不可用，集成测试将全部跳过。启动数据库：pnpm db:up（或 docker compose up -d db）',
    );
  }
  if (!redisAvailable) {
    console.warn(
      '[integration] Redis 连接或认证不可用，依赖消息总线的集成测试将跳过。请检查 REDIS_URL（不输出连接凭据）。',
    );
  }
}
