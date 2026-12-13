import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// 前端构建：产物输出到 dist/web，由本机 Node 服务同源托管；无任何外部 CDN。
export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
  },
  server: {
    host: '127.0.0.1',
  },
});
