import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import tailwind from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  base: '/dist/',
  plugins: [
    react(),
    tailwind(),
    {
      name: 'echarts-notice',
      apply: 'build',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'echarts-notice.txt',
          source: readFileSync(new URL('./node_modules/echarts/NOTICE', import.meta.url), 'utf8'),
        });
      },
    },
  ],
  build: {
    outDir: fileURLToPath(new URL('../static/dist/', import.meta.url)),
    emptyOutDir: true,
    target: 'es2022',
    license: { fileName: 'third-party-licenses.md' },
  },
});
