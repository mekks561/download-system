import { randomUUID } from 'node:crypto';
import { redis, redisSub } from '../config/redis.js';

const CHANNEL = 'download-engine:local:coordination';
const OWNER_PREFIX = 'download-engine:local:owner:';
const OWNER_TTL_MS = 45_000;
const CONTROL_TIMEOUT_MS = 10_000;

export type LocalEngineAction = 'start' | 'pause' | 'cancel' | 'forceCancel';
type Reply = { ok: true } | { ok: false; error: string };
type Message =
  | { type: 'command'; requestId: string; replyTo: string; target: string; taskId: number; action: LocalEngineAction; userId?: number }
  | { type: 'reply'; requestId: string; target: string; reply: Reply };
type Handler = (action: LocalEngineAction, userId?: number) => Promise<void>;

export const localEngineInstanceId = randomUUID();

const handlers = new Map<number, Handler>();
const pending = new Map<string, { resolve: (reply: Reply) => void; timer: NodeJS.Timeout }>();
let subscription: Promise<unknown> | undefined;
let listening = false;

function ownerKey(taskId: number): string {
  return `${OWNER_PREFIX}${taskId}`;
}

async function ensureSubscribed(): Promise<void> {
  if (!listening) {
    listening = true;
    redisSub.on('message', (channel: string, raw: string) => {
      if (channel !== CHANNEL) return;
      let message: Message;
      try {
        message = JSON.parse(raw) as Message;
      } catch {
        return;
      }

      if (message.type === 'reply') {
        if (message.target !== localEngineInstanceId) return;
        const item = pending.get(message.requestId);
        if (!item) return;
        clearTimeout(item.timer);
        pending.delete(message.requestId);
        item.resolve(message.reply);
        return;
      }

      if (message.target !== localEngineInstanceId) return;
      const handler = handlers.get(message.taskId);
      void Promise.resolve()
        .then(() => {
          if (!handler) throw new Error('本地下载引擎所有者已失去任务运行态');
          return handler(message.action, message.userId);
        })
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }),
        )
        .then((reply) => redis.publish(CHANNEL, JSON.stringify({
          type: 'reply',
          requestId: message.requestId,
          target: message.replyTo,
          reply,
        } satisfies Message)))
        .catch((error: unknown) => {
          console.error('[local-engine-coordinator] 控制响应发送失败:', error);
        });
    });
  }
  if (!subscription) {
    subscription = redisSub.subscribe(CHANNEL).catch((error: unknown) => {
      subscription = undefined;
      throw error;
    });
  }
  await subscription;
}

/** 原子认领任务；竞争时返回当前所有者，不会在两个 API 进程重复启动引擎。 */
export async function claimLocalEngine(taskId: number): Promise<string> {
  // 所有者必须先监听，否则首次远端暂停/取消只能等待超时。
  await ensureSubscribed();
  const key = ownerKey(taskId);
  const claimed = await redis.set(key, localEngineInstanceId, 'PX', OWNER_TTL_MS, 'NX');
  if (claimed === 'OK') return localEngineInstanceId;
  const owner = await redis.get(key);
  if (owner) return owner;
  return claimLocalEngine(taskId);
}

export async function getLocalEngineOwner(taskId: number): Promise<string | null> {
  return redis.get(ownerKey(taskId));
}

/** 只允许租约所有者续租，避免旧进程续写已被新进程认领的锁。 */
export async function renewLocalEngine(taskId: number): Promise<boolean> {
  const result = await redis.eval(
    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end",
    1,
    ownerKey(taskId),
    localEngineInstanceId,
    OWNER_TTL_MS,
  );
  return Number(result) === 1;
}

export async function releaseLocalEngine(taskId: number): Promise<void> {
  await redis.eval(
    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
    1,
    ownerKey(taskId),
    localEngineInstanceId,
  );
}

export function registerLocalEngine(taskId: number, handler: Handler): void {
  handlers.set(taskId, handler);
}

export function unregisterLocalEngine(taskId: number): void {
  handlers.delete(taskId);
}

/** 将启动/暂停/取消请求转给持有运行态的 API 进程，并等待其执行结果。 */
export async function controlLocalEngine(
  target: string,
  taskId: number,
  action: LocalEngineAction,
  userId?: number,
): Promise<void> {
  await ensureSubscribed();
  const requestId = randomUUID();
  const result = new Promise<Reply>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      resolve({ ok: false, error: '本地下载引擎控制请求超时' });
    }, CONTROL_TIMEOUT_MS);
    timer.unref();
    pending.set(requestId, { resolve, timer });
  });

  try {
    await redis.publish(CHANNEL, JSON.stringify({
      type: 'command', requestId, replyTo: localEngineInstanceId, target, taskId, action, userId,
    } satisfies Message));
  } catch (error) {
    const item = pending.get(requestId);
    if (item) clearTimeout(item.timer);
    pending.delete(requestId);
    throw error;
  }

  const reply = await result;
  if (!reply.ok) throw new Error(reply.error);
}
