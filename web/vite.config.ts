import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

export default defineConfig({
  base: '/painel/',
  plugins: [vue()],
  // Sem data: URI: a CSP servida pela API so aceita arquivos da propria origem.
  build: { outDir: '../dist/web', emptyOutDir: true, assetsInlineLimit: 0, modulePreload: { polyfill: false } },
  server: { proxy: { '/graphql': 'http://127.0.0.1:3000', '/oauth': 'http://127.0.0.1:3000' } },
});
