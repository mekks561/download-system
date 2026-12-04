import net from 'node:net';
import type { ChildProcess } from 'node:child_process';

export async function assertPortAvailable(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const server = net.createServer();
    server.once('error', () => reject(new Error(`本地端口 ${port} 已被占用，请关闭冲突服务或修改端口配置`)));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve()));
  });
}

export async function probePort(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    const finish = (ready: boolean) => { socket.destroy(); resolve(ready); };
    socket.setTimeout(500, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/** Watch the actual child as well as the service; an early exit must never look ready. */
export async function waitForChildReady(
  child: ChildProcess,
  name: string,
  probe: () => Promise<boolean>,
  timeoutMs = 30_000,
): Promise<void> {
  let failure: Error | undefined;
  const onError = () => { failure = new Error(`${name} 进程无法启动，请检查运行依赖和日志`); };
  const onExit = (code: number | null) => { failure = new Error(`${name} 在就绪前退出（退出码 ${code}），请检查日志`); };
  child.once('error', onError);
  child.once('exit', onExit);
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (failure) throw failure;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${name} 进程已退出`);
      const ready = await probe();
      if (failure) throw failure;
      if (ready) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`${name} 启动超时，请检查服务配置和日志`);
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    child.removeListener('error', onError);
    child.removeListener('exit', onExit);
  }
}

export async function probeApi(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) });
    const body = await response.json() as { success?: boolean; data?: { status?: string } };
    return response.ok && body.success === true && body.data?.status === 'ok';
  } catch {
    return false;
  }
}
