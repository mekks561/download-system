export const REDIS_CHANNELS = {
  TASKS_DISPATCH: 'tasks:dispatch',
  TASKS_CONTROL: 'tasks:control',
  TASKS_UPDATES: 'tasks:updates',
  TASKS_RECOVERY: 'tasks:recovery',
  TASKS_LOGS: 'tasks:logs',
  WORKER_HEARTBEAT: 'worker:heartbeat',
} as const;

export const WORKER_TTL = 30; // 30 seconds for heartbeat expiration

export const BT_DISABLED_MESSAGE =
  'BT 下载（磁力链接/种子文件）在当前版本不支持，请使用 HTTP/HTTPS 直链';
