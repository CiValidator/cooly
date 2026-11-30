import { defineConfig } from 'vite'
import path from 'node:path'

export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    rollupOptions: {
      input: {
        index: path.resolve('src/index.ts'),
        listener: path.resolve('src/listener/index.ts'),
      },
      output: {
        dir: 'dist',
        entryFileNames: '[name].js',
        format: 'cjs',
        exports: 'named',
      },
      external: ['@opencode/plugin/gui', 'node:http', 'node:net', 'node:fs', 'node:path', 'node:os', 'node:child_process'],
    },
  },
  plugins: [],
})