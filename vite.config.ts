import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        // Split the big vendor libraries into their own chunks so the app
        // chunk stays small and vendor code survives app deploys in cache.
        manualChunks: {
          react: ['react', 'react-dom'],
          viem: ['viem'],
          motion: ['framer-motion'],
        },
      },
    },
  },
})
