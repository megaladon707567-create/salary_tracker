import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => ({
  root: 'src/web',
  // GitHub Pages открывает демо из подпапки, поэтому пути относительные.
  base: mode === 'demo' ? './' : '/',
  build: { outDir: mode === 'demo' ? '../../dist-demo' : '../../dist', emptyOutDir: true },
}));
