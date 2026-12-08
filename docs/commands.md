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

An undeclared flag is a usage error (exit 2) that names the flag and suggests a declared one within two
edits (`Unknown flag --remot. Did you mean --remote?`). Tokens after `--` are never checked and reach
`ctx.rest`. A command that declares one or more `type: 'positional'` args and none with `multiple: true`
also rejects extra positional tokens (exit 2); a command that declares no positional keeps free-form
`ctx.positionals`. Help prints an optional positional as `[name]` and a `multiple` one as `<name…>` or `[name…]`.

A negative number (a token starting with `-` and a digit or `.`, like `-33.8,151`) is a value, not flags:
as a positional, and after a long option that takes a value (`--lat -33.8`; `--lat=-33.8` works too). It
stays flags if the command declares a digit as a short flag. Anything else that starts with `-` must be
passed as `--flag=value`. Tokens after `--` go to `ctx.rest` and never fill positionals.

## Working directory

A repo command runs in the directory the user ran kit from. Set `cwd: 'root'` to start it (and a
`passthrough: true` command's child) in the repo root instead, for code that resolves paths from the
root. `ctx.callerCwd` is always the directory the user ran kit from, in both modes: resolve
user-given paths against it (`resolve(ctx.callerCwd, args.out)`). With `cwd: 'root'` kit also sets
`INIT_CWD` to that directory when unset, the convention bun and npm scripts use.

`--cwd <dir>` moves kit before the repo is found, so `ctx.callerCwd` is that directory. `ctx.builtin(...)`
behaves the same from either mode: built-ins resolve from `ctx.root`. Outside a repo (`ctx.root`
undefined) `cwd: 'root'` changes nothing.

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

## Helpers

`@jordond/kit` exports what repo commands otherwise copy into a `_lib` folder:

| Export                                       | Does                                                                                                                                                 |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requireProject(ctx)`                        | `{ root, config }`, both defined, or exit 3 when kit runs outside a repo                                                                             |
| `requireTools(command, tools)`               | Exit 4 listing every tool missing from PATH, with one `brew install …, or apt install …` hint                                                        |
| `runCapture(cmd, { separate: true })`        | `{ code, stdout, stderr }`: nothing printed, the two outputs kept apart. Without `separate`: `{ code, stdout }`, stderr shown                        |
| `runOrThrow(cmd, { separate: true })`        | `{ stdout, stderr }`, or a `ProcError` whose message is the command line, the exit code and what the child wrote to stderr                           |
| `kitArgv(...argv)`                           | The command line that runs this same kit again with `argv`                                                                                           |
| `confirmTyped({ target, word, … })`          | Shows `target`, then has the person type `word` before a write                                                                                       |
| `checkWorkerSecrets(ctx, targets?, { env })` | What `kit env check --workers` finds, per target: `{ status, missing, optionalMissing, error? }`, from `wrangler secret list` on the deployed Worker |
| `run`, `runQuiet`, `runLines`, `runSteps`…   | Children with inherited, merged or line-by-line output; step trees                                                                                   |

```ts
import { confirmTyped, defineCommand, kitArgv, requireProject, requireTools, runOrThrow } from '@jordond/kit'

export default defineCommand({
  description: 'Render the store page and upload it',
  async run(ctx) {
    const { root } = requireProject(ctx)
    // `brew` and `apt` default to the tool's name.
    requireTools('kit page', [
      { name: 'magick', brew: 'imagemagick', apt: 'imagemagick' },
      { name: 'ffmpeg' },
    ])
    const { stdout } = await runOrThrow(['magick', 'identify', 'page.png'], { cwd: root, separate: true })
    ctx.log.info(stdout.trim())
  },
})
```

### A built-in with its own flags

`ctx.builtin` runs a built-in in this process with the caller's flags. When the built-in needs flags
of its own (`--quiet`, `--out`), start kit again with `kitArgv`: the child parses its flags, applies
their defaults, and its exit code is the built-in's.

```ts
await runOrThrow(kitArgv('shots', 'pages', page, '--out', tmp, '--quiet'), { cwd: root, separate: true })
```

Run it from the repo root. The child loads `.env` and the config itself.

### Confirming a production write

`confirmTyped` is for a write no one should reach by pasting an example with `--remote` added. It
prints `target` on stderr and asks the person to type `word`.

```ts
await confirmTyped({
  target: ['Remote app-config (production) gets 3 keys:', '  banner, min_version, flags'],
  word: 'app-config',
  interactive: ctx.flags.interactive,
})
```

| Situation                                                    | Result                |
| ------------------------------------------------------------ | --------------------- |
| `word` typed (surrounding spaces aside)                      | resolves              |
| no terminal: CI, `--json`, piped stdin (`interactive` false) | exit 2, nothing shown |
| Ctrl-C or Ctrl-D                                             | exit 130              |
| any other answer                                             | exit 1                |

No flag skips it, `--yes` included. Keys typed before the question appears are discarded. `prompt`
and `show` replace the terminal in a test. kit's own `kit db restore --remote` uses it.

## Reaching the Cloudflare account

A command that deploys to, reads from or writes the Cloudflare account says so with `remote`:

```ts
export default defineCommand({
  description: 'Read or write the remote config store',
  args: { remote: { type: 'boolean', description: 'The deployed store, not the local one' } },
  remote: (ctx) => !!ctx.args.remote, // or `remote: true` when every run does
  async run(ctx) { … },
})
```

With `cloudflare.accountId: 'from-env'` kit checks `CLOUDFLARE_ACCOUNT_ID` before `run`: the command
exits 3 when no id is set or the shell and `.env` disagree, and otherwise every child it starts gets
the id. `--help` never refuses, and a built-in reached through `ctx.builtin` is checked as its own
command. With any other `accountId`, `remote` changes nothing. See
[CONFIG.md](CONFIG.md#accountid-from-env).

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

A verb whose tool is not installed is skipped; `kit check kit` and `kit doctor` name the install. A repo
whose `workspace.lint` runs its own linter (Biome, say) over the tree already covers `.kit/`, so neither
asks for `vite-plus` there.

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
