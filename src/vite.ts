/**
 * `@jordond/kit/vite`: the Vite+ settings kit checks a repo's `.kit/` with. `kit lint kit` and
 * `kit format kit` pass this file to `vp` when `.kit/` has no vite.config.ts; a repo that wants more
 * spreads it into its own:
 *
 *   import kit from '@jordond/kit/vite'
 *   import { defineConfig } from 'vite-plus'
 *   export default defineConfig({ ...kit, lint: { ...kit.lint, rules: { 'no-console': 'off' } } })
 *
 * Plain values only, and no import of vite-plus: `vp` loads this file as a config by itself.
 */

/** `vp fmt`: single quotes, no semicolons, trailing commas, 120 columns. */
export const fmt: { printWidth: number; singleQuote: boolean; semi: boolean; trailingComma: 'all' } = {
  printWidth: 120,
  singleQuote: true,
  semi: false,
  trailingComma: 'all',
}

/** `vp lint`: the default rules, with the type-aware ones and the compiler's own diagnostics. */
export const lint: { options: { typeAware: boolean; typeCheck: boolean } } = {
  options: { typeAware: true, typeCheck: true },
}

const preset = { fmt, lint }

export default preset
