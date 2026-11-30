import { build } from 'esbuild'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

// The GUI loader evaluates a single file and reads both exports from it, so the
// renderer and main surfaces are bundled together behind one entry.
const entry = [
  'export { main } from "./lane/main"',
  'export { setup } from "./gui/setup"',
].join('\n')

await mkdir(join(root, 'dist'), { recursive: true })

await build({
  stdin: {
    contents: entry,
    loader: 'ts',
    resolveDir: join(root, 'src'),
    sourcefile: 'src/entry.ts',
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  jsx: 'automatic',
  external: ['electron', 'react', 'react/jsx-runtime'],
  define: { __COOLY_VERSION__: JSON.stringify(`${pkg.version}`) },
  sourcemap: true,
  outfile: join(root, 'dist', 'gui.cjs'),
  banner: { js: `/* ${pkg.name} ${pkg.version} */` },
  absWorkingDir: root,
})
