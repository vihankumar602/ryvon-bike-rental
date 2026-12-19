import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const proxyTarget = process.env.VITE_PROXY_TARGET || 'http://127.0.0.1:3000';

export default defineConfig({
  base: '/',

  plugins: [react()],

  server: {
    port: 5173,

    proxy: {
      '/api': {
        target: proxyTarget,
        changeOrigin: true,
        timeout: 180000,
        proxyTimeout: 180000,

        configure: (proxy) => {
          proxy.on('error', (err, _req, res) => {
            console.error('[Vite Proxy] Backend connection failed:', err.message);

            if (res && !res.headersSent) {
              res.writeHead(503, {
                'Content-Type': 'application/json',
              });

              res.end(
                JSON.stringify({
                  error: {
                    code: 'BACKEND_OFFLINE',
                    message: `RYVON backend is offline or unreachable at ${proxyTarget}.`,
                  },
                })
              );
            }
          });
        },
      },
    },
  },
});
