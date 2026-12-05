import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * Operator / demo console. The dev server proxies to each service so the
 * browser never needs CORS or the admin token (the proxy adds it).
 */
const admin = { 'x-admin-token': process.env.ADMIN_TOKEN ?? 'dev-admin-token' };
const target = (url: string, prefix: string) => ({
  target: url,
  changeOrigin: true,
  headers: admin,
  rewrite: (p: string) => p.replace(prefix, ''),
});

export default defineConfig({
  root: 'web',
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    watch: { usePolling: true, interval: 500 }, // bind mounts on Windows do not emit fs events
    proxy: {
      '/api/app': target(process.env.APPLICATION_URL ?? 'http://localhost:3001', '/api/app'),
      '/api/notify': target(process.env.NOTIFY_URL ?? 'http://localhost:3002', '/api/notify'),
      '/api/gw': target(process.env.GATEWAY_URL ?? 'http://localhost:4001', '/api/gw'),
      '/api/sms': target(process.env.SMS_URL ?? 'http://localhost:4002', '/api/sms'),
      '/api/portal': target(process.env.PORTAL_URL ?? 'http://localhost:3010', '/api/portal'),
    },
  },
});
