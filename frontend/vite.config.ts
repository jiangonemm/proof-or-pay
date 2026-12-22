import { defineConfig } from 'vite';

declare const process: { env: Record<string, string | undefined> };

// Default base is the GitHub Pages project subpath so a manual build can
// never ship root-relative asset URLs that 404 (white screen, 2026-12-22).
// Override with BASE_PATH=/ only for a root-hosted deployment.
export default defineConfig({
  base: process.env.BASE_PATH || '/proof-or-pay/',
  server: { port: 5173, host: true },
  preview: { port: 4173, host: true },
});
