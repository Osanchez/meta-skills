import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Builds the SPA into web/dist/, which the metaskills server serves in place of the old
// hand-written web/static/. `npm run dev` proxies /api to the running backend so the frontend
// can iterate standalone with hot-reload.
export default defineConfig({
  plugins: [react()],
  base: '/',
  build: { outDir: '../dist', emptyOutDir: true },
  server: {
    port: 5173,
    proxy: { '/api': 'http://127.0.0.1:8095' },
  },
});
