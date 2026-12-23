import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath, URL } from 'node:url'

// データと API は別プロセス(python -m wu serve、ポート 8000)が配信する。
// 開発時は vite の proxy で同一オリジンにまとめる。
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
  ],

  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },

  server: {
    proxy: {
      '/atlas': { target: 'http://127.0.0.1:8000' },
      '/api': { target: 'http://127.0.0.1:8000' },
    },
  },
})
