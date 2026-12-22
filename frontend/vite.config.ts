import { defineConfig } from 'vite';

declare const process: { env: Record<string, string | undefined> };

// BASE_PATH is set by the GitHub Pages workflow to '/proof-or-pay/' so asset
// URLs resolve under the project-pages subpath; locally it defaults to '/'.
export default defineConfig({
  base: process.env.BASE_PATH || '/',
  server: { port: 5173, host: true },
  preview: { port: 4173, host: true },
});
