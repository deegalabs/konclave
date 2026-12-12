import { defineConfig } from 'vitest/config'

// Step 0 of the hybrid box: the upstream vectors over a module built with the `hybrid` feature,
// never over the package the app ships. Run it with
//   node scripts/build-wasm.mjs --out <dir> --features hybrid
//   HYBRID_WASM_PKG=<dir> npx vitest run --config vitest.hybrid.config.ts
// The default config does not include this directory, and this one fails when the variable is unset.
export default defineConfig({
  test: {
    include: ['wasm-checks/**/*.check.ts'],
  },
})
