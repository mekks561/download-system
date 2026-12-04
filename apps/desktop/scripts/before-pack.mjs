import { fileURLToPath } from 'node:url';
import { checkPackageResources } from './package-checks.mjs';

// electron-builder calls this even when invoked directly, bypassing package scripts.
export default function beforePack(context) {
  if (context.electronPlatformName !== 'win32') throw new Error('当前桌面安装包仅验证 Windows，其他平台暂不发布');
  if (context.arch !== 1) throw new Error('当前桌面安装包仅支持 Windows x64，请勿跨架构复用本机原生依赖');
  checkPackageResources(fileURLToPath(new URL('..', import.meta.url)));
}
