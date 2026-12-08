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

### Reserved flags

kit parses these for every command, so a repo command cannot declare them as `args`. The command fails
to load, exit 2, naming the file, when it:

- declares `help` or `version` (a flag or a positional);
- declares a global flag (`json`, `dry-run`, `yes`, `verbose`, `quiet`, `bail`) with another type or another
  `short`; redeclaring one with its own type and no other short is the same flag and still loads;
- gives any other flag a reserved short (`-h`, `-V`, `-n`, `-y`, `-v`, `-q`).

A `passthrough` command declares no flags and is not checked. Only the command being run fails the run:
`kit --help`, an unknown command and `kit completion` skip a file that does not load (a reserved flag, a
syntax error) and name it on stderr as broken, with the reason.

| Flag        | Short |
| ----------- | ----- |
| `--help`    | `-h`  |
| `--version` | `-V`  |
| `--json`    |       |
| `--dry-run` | `-n`  |
| `--yes`     | `-y`  |
| `--verbose` | `-v`  |
| `--quiet`   | `-q`  |
| `--bail`    |       |

```
.kit/commands/seed.ts declares --version, a flag kit reserves
.kit/commands/seed.ts declares the positional <version>, a name kit reserves
```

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

An override that handles only some invocations runs the built-in for the rest: a repo `config.ts` with
`override: true` calls `await ctx.builtin('config')` for the subcommands it does not handle.

## Helpers

`@jordond/kit` exports what repo commands otherwise copy into a `_lib` folder:

| Export                                                     | Does                                                                                                                                                                             |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requireProject(ctx)`                                      | `{ root, config }`, both defined, or exit 3 when kit runs outside a repo                                                                                                         |
| `requireTools(command, tools)`                             | Exit 4 listing every tool missing from PATH, with one `brew install …, or apt install …` hint                                                                                    |
| `runCapture(cmd, { separate: true })`                      | `{ code, stdout, stderr }`: nothing printed, the two outputs kept apart. Without `separate`: `{ code, stdout }`, stderr shown                                                    |
| `runOrThrow(cmd, { separate: true })`                      | `{ stdout, stderr }`, or a `ProcError` whose message is the command line, the exit code and what the child wrote to stderr                                                       |
| `kitArgv(...argv)`                                         | The command line that runs this same kit again with `argv`                                                                                                                       |
| `confirmTyped({ target, word, … })`                        | Shows `target`, then has the person type `word` before a write                                                                                                                   |
| `checkWorkerSecrets(ctx, targets?, { env })`               | What `kit env check --workers` finds, per target: `{ status, missing, optionalMissing, error? }`, from `wrangler secret list` on the deployed Worker                             |
| `readWranglerConfig(dir)`                                  | `{ file, data }` for the `wrangler.jsonc`, `.json` or `.toml` in `dir`, parsed; undefined when there is none or it does not parse                                                |
| `pinCloudflareAccount(ctx)`                                | Pins `cloudflare.accountId` for every child kit starts afterwards and returns the id (undefined when none)                                                                       |
| `childEnv(env?)`                                           | The environment a child gets: `process.env`, the pinned account, `kit` on `PATH`, then `env`. Pass it to a raw `Bun.spawn`                                                       |
| `d1Query(ctx, sql, { db, remote, statement, env, write })` | The rows of one statement on a `cloudflare.d1` database; see [D1 and KV](#d1-and-kv)                                                                                             |
| `kvGet`, `kvPut`, `kvDelete`, `kvList`                     | Read, write, delete or list keys of a worker target's KV binding; see [D1 and KV](#d1-and-kv)                                                                                    |
| `d1Execute(ctx, file, { db, remote, env })`                | Runs a SQL file on a `cloudflare.d1` database; always a write; see [D1 and KV](#d1-and-kv)                                                                                       |
| `emitJson(value)`                                          | Writes the one `--json` document of a repo command; see [Your own `--json` document](#your-own---json-document)                                                                  |
| `startScreenRecording(ctx, target, device, file)`          | Records an emulator or simulator at native size into `file`; `{ file, stop(), cancel() }`. `recordingExt(target)` is `mp4` or `mov`; `file` may end `.webm` on an older emulator |
| `run`, `runQuiet`, `runLines`, `runSteps`…                 | Children with inherited, merged or line-by-line output; step trees                                                                                                               |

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

Run it from the repo root. The child loads `.env` and the config itself. With `--json`, stdout is exactly
one document, so `JSON.parse(stdout)` the whole of it.

### Your own `--json` document

Under `--json` a repo command that throws gets kit's `{ "ok": false, "error": … }` document, unless a
document was already written. A command with its own result (a findings array) writes it with
`emitJson(value)` and fails by throwing a `KitError` (or setting `process.exitCode`) after it; kit then
adds nothing, so stdout stays one document and the exit code is the error's.

```ts
import { emitJson, ExitCode, KitError } from '@jordond/kit'

emitJson({ findings })
if (findings.length) throw new KitError(`${findings.length} findings`, undefined, ExitCode.failed)
```

A run has one document. A second `emitJson` call writes nothing and prints a warning on stderr. A
document written with `console.log` is not known to kit, so use `emitJson` for it.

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

With any `cloudflare.accountId`, a repo command whose `remote` holds gets that account pinned as
`CLOUDFLARE_ACCOUNT_ID` for every child it starts, so a stale id exported in the shell cannot retarget
it. `'from-wrangler'` exits 3 when the worker's wrangler config has no `account_id`. With
`'from-env'` kit checks `CLOUDFLARE_ACCOUNT_ID` before `run` instead, for built-ins too: the command
exits 3 when no id is set or the shell and `.env` disagree. `--help` never refuses, and a built-in
reached through `ctx.builtin` is checked as its own command. Without an `accountId`, `remote` changes
nothing. Built-ins pin where they run wrangler, as before. See [CONFIG.md](CONFIG.md#accountid-from-env).

kit's own helpers (`kitArgv`, `run`, `runCapture`…) carry the pin. A raw `Bun.spawn` does not: it
starts from the environment kit was launched with. Pass `env: childEnv()`, which adds the pinned
account (and `kit` on `PATH`). A command that is not `remote` can call `pinCloudflareAccount(ctx)`
first. A CI step that runs a `remote` kit command no longer needs its own hardcoded
`CLOUDFLARE_ACCOUNT_ID`.

## D1 and KV

`d1Query`, `d1Execute`, `kvGet`, `kvPut`, `kvDelete` and `kvList` run wrangler from the owning worker target's directory with the account
pinned (`kit` installs a missing wrangler first). They never prompt: a command that writes to a deployed
store confirms first (`confirmTyped`). Pass `remote: true` for the deployed store; the default is the
local one. `env` is a wrangler environment (`--env`), for a binding declared only under `env.<name>`.
A failed wrangler throws a `KitError` (exit 1) carrying wrangler's own error text (or the last lines of
its output), redacted; a value passed to `kvPut` is registered for redaction first.

- **Account.** With `remote: true` the call takes the strict pin a `remote` command gets, whether or not
  the calling command is marked `remote`: with `cloudflare.accountId: 'from-env'` it exits 3 unless
  `CLOUDFLARE_ACCOUNT_ID` names one account, so the shell's ambient account never reaches wrangler.
- **`--dry-run`.** `kvPut` and `kvDelete` log the key and the target (never the value) and change
  nothing; `d1Execute` is always a write, so it logs the database and the file and runs nothing. `d1Query`
  runs as a read unless you pass `write: true`; with `write: true` it logs the database (the SQL only
  with `--verbose`), returns `[]` and runs nothing. A write that omits `write: true` is not dry-run safe.
- **Leading dashes.** SQL goes as `--command=<sql>` and the prefix as `--prefix=<key>`, so SQL like
  `-- note` is never a flag. A key that starts with `-` is refused (exit 2). A value that starts with `-`
  travels through a 0600 file (`--path`).
- **Cost.** `kvGet` lists `--prefix=<key>` to tell a missing key from a present one: a local `get`
  prints `Value not found` and exits 0, and a remote one fails with a 404 that a missing namespace shares.
  The listing walks every key that starts with `key`, so keep keys specific.
- **`kvList` has no limit.** Wrangler follows the list cursor to the end, local and remote, and prints
  every matching key as one array (1000 keys per request, but all requests). A large namespace is slow
  and held in memory: pass `prefix`.
- **`kvDelete` and an absent key.** Wrangler's delete asks nothing and does not tell a present key from
  an absent one: local prints the same lines and exits 0, and the deployed API's delete is idempotent.
  So deleting an absent key resolves. Check with `kvGet` first when the difference matters.
- **`d1Execute`.** `file` is resolved against the repo root and must exist (exit 2 otherwise). Wrangler
  asks "Ok to proceed?" before a deployed file run; `remote: true` passes `--yes` so it never stops.
  Confirm a remote run with `confirmTyped` first. No retry: a failure throws a `KitError` (exit 1).

```ts
import { confirmTyped, d1Query, defineCommand, kvGet, kvPut } from '@jordond/kit'

export default defineCommand({
  description: 'Publish the config row to KV',
  args: { remote: { type: 'boolean', description: 'The deployed store' } },
  remote: (ctx) => !!ctx.args.remote,
  async run(ctx) {
    const [row] = await d1Query<{ data: string }>(
      ctx,
      'SELECT data FROM config ORDER BY version DESC LIMIT 1',
      {
        db: 'config', // a `cloudflare.d1` key or name; omit for the only or default one
        remote: !!ctx.args.remote,
      },
    )
    const kv = { target: 'api', binding: 'CONFIG', remote: !!ctx.args.remote }
    if (ctx.args.remote)
      await confirmTyped({
        target: ['Remote CONFIG KV gets "latest"'],
        word: 'CONFIG',
        interactive: ctx.flags.interactive,
      })
    const before = await kvGet(ctx, 'latest', kv) // undefined when the key is not there
    if (before?.value !== row?.data) await kvPut(ctx, 'latest', row!.data, { ...kv, metadata: { by: 'kit' } })
  },
})
```

| Helper                                                     | Returns                                                                                                 |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `d1Query(ctx, sql, { db, remote, statement, env, write })` | The rows of statement `statement` (default the first). Several statements in `sql` give several results |
| `kvGet(ctx, key, { target, binding, remote })`             | `{ value, metadata? }`, or undefined when the key is absent. `value` is exactly what wrangler prints    |
| `kvPut(ctx, key, value, { …, metadata })`                  | Nothing. `metadata` is JSON-encoded                                                                     |
| `kvDelete(ctx, key, { … })`                                | Nothing, whether or not the key was there                                                               |
| `kvList(ctx, { …, prefix })`                               | `{ name, expiration?, metadata? }[]`, every key (see the limit above)                                   |
| `d1Execute(ctx, file, { db, remote, env })`                | Nothing. Runs the SQL file; always a write                                                              |

A value travels as one argv element, so keep it small; for a large one run `wrangler kv key put --path`
yourself. `readWranglerConfig(dir)` reads a worker's bindings (`kv_namespaces`, `d1_databases`)
when a command needs to find a binding name.

## Devices and app storage

A seed flow for the app on a simulator or emulator: pick the device, replace some files in the app's
storage, start the app, read a file it wrote back. `target` is `'ios' | 'ipad' | 'android'` (`DeviceTarget`).

```ts
import { defineCommand, launchApp, pushAppFiles, readAppFile, resolveDevice } from '@jordond/kit'

export default defineCommand({
  description: 'Seed the app with a generated database and check it opened',
  async run(ctx) {
    const device = await resolveDevice(ctx, 'android')
    const seeded = await pushAppFiles(ctx, 'android', device, {
      copy: [{ from: `${ctx.callerCwd}/build/seed/app.db`, to: 'databases/app.db' }],
      remove: ['databases/app.db-wal', 'databases/app.db-shm'],
    })
    await launchApp(ctx, 'android', seeded.device) // an emulator can change serial after `adb root`
    const state = await readAppFile(ctx, 'android', seeded.device, 'files/state.json')
    ctx.log.info(state === undefined ? 'the app wrote no state yet' : state)
  },
})
```

Paths in the app's storage are relative to the iOS data container or to Android `/data/data/<package>`,
the same as `fixtures.files`. Each `copy.from` is an absolute path on this machine; a directory's
contents replace `to`. `pushAppFiles` removes every `remove` path and each `to` first, refuses a
physical iPhone or iPad, needs a debuggable build (or root) on Android, and under `--dry-run` logs
the plan (your `from` paths) and writes nothing. Links are never copied: a link inside a directory is
skipped, and a `from` that is itself a link is refused. `readAppFile` returns undefined for a file that
is not there and throws when the storage cannot be reached (not installed, not debuggable); the two are
different answers. On Android it reads through `run-as` only (never `adb root`, which restarts adbd and
can change the emulator's serial) and throws when the build is not debuggable.

Listing, booting and shutting devices down stay on the CLI: `kitArgv('device', 'boot', 'android', '--json')`
(also `device list`, `device shutdown`) prints one JSON document to parse.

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
