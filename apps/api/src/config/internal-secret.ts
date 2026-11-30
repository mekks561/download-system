const DEV_FALLBACK_SECRET = 'dev-only-internal-secret';
let fallbackWarned = false;

/**
 * 读取 Master ↔ Worker 内部通信密钥（X-Internal-Secret 请求头）。
 *
 * 生产环境缺失时直接抛错（fail-fast），避免回退到公开默认值后被同网段伪造
 * 内部下载 / 文件流请求；开发与测试环境退回进程内固定临时值并告警一次。
 */
export function getInternalSecret(): string {
  const fromEnv = process.env.INTERNAL_SECRET?.trim();
  if (fromEnv) return fromEnv;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('INTERNAL_SECRET 未设置：生产环境必须配置内部通信密钥');
  }
  if (!fallbackWarned) {
    console.warn(
      '[internal-secret] 警告：INTERNAL_SECRET 未设置，正在使用仅适用于本地开发的临时密钥。生产环境启动将被拒绝。',
    );
    fallbackWarned = true;
  }
  return DEV_FALLBACK_SECRET;
}
