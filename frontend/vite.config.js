import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: '../web/dist',
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    // `npm run dev` + `go run ./cmd/devserver` for UI development
    proxy: { '/api': 'http://127.0.0.1:8080' },
  },
});
