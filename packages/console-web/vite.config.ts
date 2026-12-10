import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 前端在根路径由 report-console 的 Node 服务托管。
// 开发时 `pnpm dev` 起 5173,把 /api 代理回控制台服务,避免跨域与两套数据源。
const CONSOLE_ORIGIN = process.env.EVO_CONSOLE_ORIGIN ?? 'http://127.0.0.1:8610';

export default defineConfig({
  base: '/',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: CONSOLE_ORIGIN, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
