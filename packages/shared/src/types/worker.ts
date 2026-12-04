export type WorkerStatus = 'online' | 'offline' | 'busy';

export interface WorkerHeartbeat {
  workerId: string;
  status: WorkerStatus;
  region: string; // Industrialization 2.0: Multi-Region support
  ip: string;
  port: number;
  cpuUsage: number;
  memoryUsage: {
    total: number;
    free: number;
  };
  diskUsage: {
    total: number;
    available: number;
  };
  activeTasks: number;
  timestamp: string;
}

export interface TaskDispatchPayload {
  taskId: number;
  userId: number;
  url: string;
  protocol: 'http' | 'magnet' | 'torrent';
  filename?: string;
  metadata?: unknown;
  limits?: {
    speed?: number;
  };
}

export type TaskControlAction = 'pause' | 'resume' | 'cancel' | 'delete';

export interface TaskControlPayload {
  taskId: number;
  action: TaskControlAction;
  /**
   * 任务的物理文件名。delete 时 Worker 已无可取消的引擎（任务已完成），
   * 必须靠它定位并清理落盘文件，否则会留下永久孤儿。
   */
  filename?: string;
  /**
   * resume 时必带的分发参数。
   * Worker 侧暂停后运行时引擎已释放，仅凭 taskId 无法重建下载（缺 url / filename），
   * 由 Master 从数据库记录里补齐。
   */
  dispatch?: TaskDispatchPayload;
}

export interface TaskUpdatePayload {
  taskId: number;
  workerId: string;
  status: string;
  progress: number;
  downloadedBytes: string; // BigInt to string
  totalBytes: string;
  speed: string;
  peers?: number;
  error?: string;
  /** 实际落盘文件名。引擎遇到同名文件会自动改名，与任务创建时的 filename 可能不同 */
  filename?: string;
  fullPath?: string; // Industrialization 2.0: Native Desktop path support
  /** 迁移完成时目标节点已有同尺寸文件（未真正写入新副本），此时不得清理源文件 */
  migrationReused?: boolean;
  timestamp: string;
}
