import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  // Pages still supplies the retired origin, which takes precedence over .env.production.
  // Only migrate that legacy value. Keep local proxies and custom deployments intact.
  define: process.env.VITE_BACKEND_CHAT_API === 'https://market-api.rowlandw3ai.shop/api/chat'
    ? { 'import.meta.env.VITE_BACKEND_CHAT_API': JSON.stringify('https://api.market.twin-ai.online/api/chat') }
    : {},
  server: {
    proxy: {
      '/v1': {
        target: 'http://localhost:3300',
        changeOrigin: true,
      },
      '/api': {
        target: 'http://localhost:3300',
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/setupTests.ts'],
  },
})
