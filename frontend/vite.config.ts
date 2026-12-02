import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The main checkout uses fixed ports away from the common defaults (5173, 8000) that other local
// projects use. Git worktrees get their own pair from .worktree-env.ps1 / .sh (8742+N, 5742+N).
// strictPort makes a clash fail loudly instead of silently moving to another port.
const backendPort = process.env.PIERCE_API_PORT || '8742'
const frontendPort = Number(process.env.PIERCE_WEB_PORT || 5742)

export default defineConfig({
  plugins: [react()],
  server: {
    port: frontendPort,
    strictPort: true,
    proxy: { '/api': { target: `http://127.0.0.1:${backendPort}` } },
  },
  preview: { port: frontendPort, strictPort: true },
})
