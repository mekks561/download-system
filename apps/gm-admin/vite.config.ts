import { defineConfig, loadEnv } from 'vite';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ mode }) => {
  // 端口唯一来源是仓库根 .env；Vite 的根目录在 apps/gm-admin，需要显式指定 envDir。
  const envDir = fileURLToPath(new URL('../..', import.meta.url));
  const env = loadEnv(mode, envDir, '');
  const adminPort = Number(process.env.ADMIN_PORT || env.ADMIN_PORT || 3006);
  const apiPort = Number(process.env.API_PORT || env.API_PORT || 5001);

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: adminPort,
      proxy: {
        '/api': {
          target: `http://127.0.0.1:${apiPort}`,
          changeOrigin: true,
        },
      },
    },
    build: {
      outDir: 'build',
      sourcemap: 'hidden',
      target: 'es2020',
    },
  };
});
