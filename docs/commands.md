# Repo commands

`.kit/commands/<path>.ts` adds `kit <path>`; the file path is the command path. Keep heavy imports
inside `run` so help stays fast.

## Flags

`args` declares the flags (`type: 'boolean' | 'string' | 'number' | 'enum' | 'positional'`). A boolean with
`default: true` is turned off as `--no-<flag>`, and help lists it as `--[no-]<flag>`; `negatable: false` removes the
negation. A boolean without a default takes `--no-<flag>` only when it sets `negatable: true`.

```ts
args: { build: { type: 'boolean', default: true, description: 'Build the app first' } },   // --no-build
```

## Wrapping a built-in

Set `override: true` to replace a built-in with the same path. The override can still run the
built-in through `ctx.builtin(path, options)`, so it only adds what the repo needs.

`ctx.builtin` options (each defaults to the caller's own):

| Option        | Effect                                                                              |
| ------------- | ----------------------------------------------------------------------------------- |
| `mute`        | Regex; matching child-output lines never reach the tree, failure output or `--json` |
| `args`        | Flag values the built-in sees                                                       |
| `positionals` | Targets the built-in sees (`kit test api` → `['api']`)                              |
| `rest`        | Arguments after `--`                                                                |

Example: an app's iOS test link pulls in RevenueCat's prebuilt static libraries (`purchases-kmp`), which
were built with `-gmodules` on RevenueCat's CI. ld warns about each one's missing module cache, about
74 times per run, and has no switch to silence just those. Muting them on RevenueCat's build path
keeps every other linker warning:

```ts
// .kit/commands/test.ts
import { defineCommand } from '@jordond/kit'

/** ld: "… /Users/distiller/project/kn-core/… was built with -gmodules …" from purchases-kmp's static libs. */
const REVENUECAT_MODULE_CACHE_NOISE = /\/Users\/distiller\/project\/kn-(core|ui)\/|built with -gmodules/

export default defineCommand({
  description: 'Run the test suites',
  override: true,
  async run(ctx) {
    await ctx.builtin('test', { mute: REVENUECAT_MODULE_CACHE_NOISE })
  },
})
```

`kit test`, `kit test client` and `kit test --json` all keep working; only the noise is gone.

## Checking the commands

The code under `.kit/` (`commands/`, `preflights/`, `test/` and `kit.config.ts`) is a target named `kit`,
with no entry in `targets` and no config files of its own:

```sh
kit check kit      # vp lint, vp fmt --check, tsc --noEmit
kit format kit     # vp fmt
kit test kit       # bun test, when .kit/ has a test file
kit check          # every target, this one included
```

| Verb        | Runs in `.kit/`             | Settings                                                             |
| ----------- | --------------------------- | -------------------------------------------------------------------- |
| `typecheck` | `tsc --noEmit`              | `.kit/tsconfig.json`, else kit's base (`@jordond/kit/tsconfig.json`) |
| `lint`      | `vp lint`, `vp fmt --check` | `.kit/vite.config.ts`, else kit's preset (`@jordond/kit/vite`)       |
| `format`    | `vp fmt`                    | the same                                                             |
| `test`      | `bun test`                  | only when `commands/`, `preflights/` or `test/` holds a test file    |

The target exists when `.kit/` has a `commands/`, `preflights/` or `test/` directory. A target the repo
declares as `kit`, or any target whose `dir` is `.kit`, replaces it. With `--affected` it owns the files
under `.kit/` except `kit.config.ts`, `package.json` and the lockfile, which still affect every target.

The tools are the repo's: `typescript` and `vite-plus` (a Node program) in the install dir, plus
`@types/bun` for the base's `types`.

```sh
cd .kit && bun add -d typescript vite-plus @types/bun
```

A verb whose tool is not installed is skipped; `kit check kit` and `kit doctor` name the install.

### tsconfig

`kit init` writes `.kit/tsconfig.json` as one line, which is also what an editor reads:

```json
{ "extends": "@jordond/kit/tsconfig.json" }
```

The base is ES2022, `moduleResolution: Bundler`, `strict`, `noUncheckedIndexedAccess`,
`verbatimModuleSyntax`, `types: ["bun"]` and `noEmit`, and includes `commands`, `preflights`, `test` and
`kit.config.ts` next to the file that extends it. Add `compilerOptions` or `include` after `extends` to
change it. With no `.kit/tsconfig.json`, `kit check kit` uses the base on the same files.

### Lint and format

The preset is Vite+ lint with `typeAware` and `typeCheck`, and `vp fmt` with single quotes, no
semicolons, trailing commas and 120 columns. To change it, write `.kit/vite.config.ts` and spread the
preset:

```ts
// .kit/vite.config.ts
import kit from '@jordond/kit/vite'
import { defineConfig } from 'vite-plus'

export default defineConfig({
  ...kit,
  lint: { ...kit.lint, rules: { 'no-console': 'off' } },
})
```

`kit doctor` warns about a `.kit/tsconfig.json` or `.kit/vite.config.ts` that only repeats these defaults.

## zod

`@jordond/kit/zod` is the zod kit parses `kit.config.ts` with. Import it in commands and preflights
instead of `zod`, so the repo's schemas and kit's are one copy:

```ts
import { z } from '@jordond/kit/zod'

const Args = z.object({ name: z.string() })
```

A tsconfig `paths` entry that pins `zod` to `./node_modules/zod` is no longer needed.
