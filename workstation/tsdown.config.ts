import { defineConfig } from 'tsdown'

// The workstation is a Host-only bundle: the workbench UI is a standalone
// Vite application under `ui/`, served by the Host plugin, not a DSH client
// plugin. Keeping the two apart is what keeps the UI from inheriting the
// harness's own component, slot, and conversation machinery.
export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    outDir: 'lib',
    format: 'esm',
    fixedExtension: false,
    platform: 'node',
    target: 'es2024',
    dts: true,
    clean: true,
    deps: { neverBundle: [/^@deepseek-ai\//, 'zod'] },
  },
])
