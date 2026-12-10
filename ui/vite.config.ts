import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The Site Manager chat app. Built to ui/dist and served by the factory gateway
// (src/mastra/gateway), which also handles sign-in and the API.
export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // One bundle is fine on a local network (about 250 KB compressed).
    chunkSizeWarningLimit: 1200,
  },
});
