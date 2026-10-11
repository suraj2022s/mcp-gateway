import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The dev server proxies to a gateway reached by `kubectl port-forward` on
// 18080, so the dashboard can be developed against the real cluster rather
// than a mock. In the cluster there is no proxy: the Ingress routes /api and
// /mcp to the gateway and everything else to this app's nginx, which is why
// every request in the code is a same-origin relative path.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:18080', changeOrigin: false },
      '/mcp': { target: 'http://127.0.0.1:18080', changeOrigin: false },
    },
  },
  build: { outDir: 'dist', sourcemap: false },
});
