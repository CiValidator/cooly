import { build } from 'esbuild'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

await mkdir(join(root, 'dist'), { recursive: true })

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  absWorkingDir: root,
  banner: { js: `/* ${pkg.name} ${pkg.version} */` },
}

// The CLI loads the server half into the process that talks to providers.
await build({
  ...shared,
  entryPoints: [join(root, 'src', 'server.ts')],
  format: 'esm',
  outfile: join(root, 'dist', 'server.js'),
  packages: 'external',
  define: { __COOLY_VERSION__: JSON.stringify(pkg.version) },
})

// The desktop evaluates one CommonJS file and reads a default-exported
// `Plugin.define`; the host supplies these modules, so they stay external.
await build({
  ...shared,
  entryPoints: [join(root, 'src', 'gui', 'index.ts')],
  format: 'cjs',
  jsx: 'automatic',
  outfile: join(root, 'dist', 'gui.cjs'),
  external: ['electron', 'react', 'react/jsx-runtime', '@opencode/plugin/gui', '@opencode/plugin/gui/main', 'effect'],
  define: { __COOLY_VERSION__: JSON.stringify(pkg.version) },
})
