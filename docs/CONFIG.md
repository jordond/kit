# kit.config.ts reference

Every field of `kit.config.ts`, with defaults, validation rules and full examples. The schema is
`src/config/schema.ts`; the other pages in this
directory cover the commands that read each block.

- [The file](#the-file)
- [Top-level fields](#top-level-fields)
- [`name`](#name)
- [`gradle` and `toolchain`](#gradle-and-toolchain)
- [`versions`](#versions)
- [`targets`](#targets)
- [`workspace`](#workspace)
- [`env`](#env)
- [`cloudflare`](#cloudflare)
- [`app`](#app)
- [`devices`](#devices)
- [`maestro`](#maestro)
- [`fixtures`](#fixtures)
- [`shots`](#shots)
- [`release`](#release)
- [Validation rules](#validation-rules)
- [Environment variables](#environment-variables)
- [Examples](#examples)

## The file

```ts
import { defineConfig } from '@jordond/kit'

export default defineConfig({
  name: 'my-app',
  targets: {
    api: { kind: 'worker', dir: 'apps/api' },
  },
})
```

- **Location.** `kit.config.ts` in the repo root, or `.kit/kit.config.ts` next to kit's `node_modules`
  (editors resolve the `@jordond/kit` import there). The root file wins when both exist.
- **Root.** kit walks up from the working directory to the nearest dir holding either file; that dir is
  the repo root. `KIT_ROOT` names it outright.
- **Paths.** Every path in the config is relative to the repo root, in both locations.
- **Values only.** The default export is a plain object: strings, numbers, booleans, lists. `defineConfig`
  only adds types. Logic goes in `.kit/commands/<verb>.ts` or a `release.preflight` module.
- **Unknown keys warn.** A key kit does not know is dropped with a warning naming it, so a typo is
  visible and a config written for a newer kit still runs on an older one.
- **Errors.** An invalid file exits 3 and lists each problem by path:

  ```
  Invalid kit.config.ts:
    targets.api.kind: Invalid option: expected one of "gradle"|"kotlin"|…
    cloudflare.d1.main.target: Unknown target "apii"
  ```

- **Inspect.** `kit config` prints `{ root, config }` as JSON: the parsed file with defaults applied.
- **`.env`.** `<root>/.env` is loaded into the environment before commands run; values already set win.

## Top-level fields

| Field                                | Required          | For                                                                              |
| ------------------------------------ | ----------------- | -------------------------------------------------------------------------------- |
| [`name`](#name)                      | yes               | Project name                                                                     |
| [`gradle`](#gradle-and-toolchain)    | no                | Gradle build root. Exclusive with `toolchain`                                    |
| [`toolchain`](#gradle-and-toolchain) | no                | Kotlin toolchain (Amper) root. Exclusive with `gradle`                           |
| [`versions`](#versions)              | no                | Where version names live: `kit version`, `kit release`                           |
| [`targets`](#targets)                | no (default `{}`) | What `kit lint`, `test`, `build`, `dev`, `deploy` run                            |
| [`workspace`](#workspace)            | no                | Repo-wide commands for the same verbs                                            |
| [`codegen`](#codegen)                | no                | Committed generated code: `kit codegen`, the drift check in `kit check`          |
| [`affected`](#affected)              | no                | Changed files `--affected` and `kit affected` ignore                             |
| [`env`](#env)                        | no                | `.env` schema, rendered outputs, secret destinations: `kit env`                  |
| [`cloudflare`](#cloudflare)          | no                | Account id and D1 databases: `kit db`, worker commands                           |
| [`app`](#app)                        | no                | The debug app `kit app`, `kit qa`, `kit shots` build and drive                   |
| [`devices`](#devices)                | no                | How kit boots devices                                                            |
| [`maestro`](#maestro)                | no                | Maestro flows and suites: `kit qa`, `kit shots`, `kit maestro`                   |
| [`fixtures`](#fixtures)              | no                | App state to load onto a device: `kit fixture`                                   |
| [`shots`](#shots)                    | no                | Store screenshot export and artwork pages: `kit shots export`, `kit shots pages` |
| [`release`](#release)                | no                | Store releases, services, store listing: `kit release`                           |
| [`iap`](#iap)                        | no                | In-app products synced to the stores: `kit iap`                                  |

## `name`

`string`, non-empty. The project name. Docker targets tag their image `<name>-<target>` (lower-cased,
other characters replaced with `-`).

## `gradle` and `toolchain`

Set one or neither, never both.

```ts
gradle: { root: 'apps/client', init: ':shared:dependencies' },
// or
toolchain: { root: '.', init: 'show dependencies -m shared' },
```

| Field            | Type                 | Meaning                                                                                         |
| ---------------- | -------------------- | ----------------------------------------------------------------------------------------------- |
| `gradle.root`    | `string`             | Dir holding `gradlew`. Gradle tasks of every `gradle` target run here                           |
| `gradle.init`    | `string \| string[]` | Tasks `kit init` runs to fetch the wrapper and dependencies. Default: none                      |
| `toolchain.root` | `string`             | Dir holding the `kotlin` wrapper and `project.yaml`. `./kotlin` and `ktlint` run here           |
| `toolchain.init` | `string \| string[]` | `./kotlin` argument strings `kit init` runs. Default `--version`, which downloads the toolchain |

Without the block, a `gradle` or `kotlin` target runs in its own `dir`. `release.fastlaneDir` defaults
to whichever root is set.

## `versions`

```ts
versions: {
  file: 'apps/client/gradle/libs.versions.toml',
  keys: { ios: 'app-ios-version', android: 'app-android-version', api: 'api-version' },
},
```

| Field           | Type                     | Meaning                                                                                                                                                   |
| --------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `file`          | `string`                 | A TOML file with a `[versions]` table                                                                                                                     |
| `keys`          | `Record<string, string>` | kit's name for a version → the key in `[versions]`                                                                                                        |
| `commitMessage` | `string`                 | The `kit version bump` commit subject; `{changes}` is `ios 1.5.0, android 1.5.0`. Default `chore(release): {changes}`. One line, and it needs `{changes}` |

Values are `MAJOR.MINOR.PATCH`. `ios` and `android` are the names mobile releases read;
`kit version bump --platform <name>` takes any name in `keys`, and `release.services.<s>.versionKey`
refers to one. Build numbers are never stored: they come from the store.

`commitMessage: 'chore(release): {changes} [skip ci]'` keeps CI from running on the bump commit; GitHub
itself honours `[skip ci]`. A message that keeps the `chore(release):` prefix stays out of
`kit changelog`. With `kit version bump --pr` the skip marker also skips the PR's checks, so a required
check never reports: leave the marker out when you bump through a PR.

## `targets`

A map of name → target. The name is what commands take: `kit test api`. `workspace` is reserved.

```ts
targets: {
  client: { kind: 'gradle', dir: 'apps/client' },
  api: {
    kind: 'worker',
    dir: 'apps/api',
    envs: ['staging', 'production'],
    paths: ['packages/shared', 'schema/**/*.sql', '!**/*.md'],
    typecheck: 'tsc --noEmit',
    dev: { before: ['env sync'] },
    deploy: { before: ['env sync'] },
  },
  site: { kind: 'astro', dir: 'apps/site', lint: false },
  tools: { kind: 'custom', dir: 'tools', test: ['bun test', 'bun run verify'] },
},
```

| Field                                                           | Type                                                                                         | Meaning                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`                                                          | `'gradle' \| 'kotlin' \| 'worker' \| 'vite' \| 'astro' \| 'package' \| 'docker' \| 'custom'` | Picks the default command for each verb                                                                                                                                                                                                                                   |
| `dir`                                                           | `string`                                                                                     | The target's dir. Commands run here; changes under it select the target for `--staged` and `--affected`                                                                                                                                                                   |
| `envs`                                                          | `string[]`                                                                                   | Values `--env` accepts for this target. `--env` on a target without `envs` is a usage error                                                                                                                                                                               |
| `paths`                                                         | `string[]`                                                                                   | Dirs or globs outside `dir` whose changes also affect the target. A glob matching a dir claims everything under it; a `!` entry excludes, applied last and never to `dir`. Workspace packages the target depends on are added automatically (see [`affected`](#affected)) |
| `lint`, `format`, `typecheck`, `test`, `build`, `dev`, `deploy` | command, or `{ run?, before?, mute? }` (`dev` also `watch?`, `ready?`)                       | Overrides the kind's default for that verb; `before` lists kit commands run first, `mute` drops matching output lines. `build` also takes `release` (see below)                                                                                                           |
| `afterDeps`                                                     | command                                                                                      | Runs in `dir` after `kit deps update` or `kit deps latest` changed a package the target installs. `false` turns off the default for Workers: see [After a change](deps.md#after-a-change)                                                                                 |

**The `kit` target.** A repo with code under `.kit/` (`commands/`, `preflights/` or `test/`) has a
built-in target named `kit`: `kit check kit` runs `vp lint`, `vp fmt --check` and `tsc --noEmit` there, and
`kit test kit` runs `bun test`, with kit's own tsconfig and Vite+ preset unless `.kit/` has a
`tsconfig.json` or `vite.config.ts`. Declaring a target named `kit`, or one whose `dir` is `.kit`, replaces
it with the declared commands. See [Checking the commands](commands.md#checking-the-commands).

**A command** is a string, a list of strings run in order, or `false`:

- A string runs through `sh -c` in the target's `dir`. Arguments after `--` on the command line are
  appended (`kit test api -- --watch`). `kit …` in a command string runs the kit that is running: its
  launcher is first on the child's `PATH`. Outside a project (or from a source checkout with no
  `bin/kit`) nothing is added, and a launcher re-resolves from the child's directory (`KIT_DEV`, then
  the repo's copy), so a source checkout run without `KIT_DEV` can start a different kit.
- On a `gradle` target, a Gradle task name (`spotlessCheck`, `:shared:test`) runs through `./gradlew` in
  `gradle.root` instead. A list of task names is one Gradle invocation.
- `false` turns the kind's default off: the target does not support that verb.
- A verb with no override and no kind default is skipped for that target.

**The object form**, for every verb: `{ run?, before?, mute? }`.

- `run` is the verb's command, a string, list or `false` as above. Absent, the kind's default runs, so
  `dev: { before: ['env sync'] }` adds a step to the kind's `dev` and overrides nothing.
- `before` is a list of kit commands without the `kit` prefix (`'env sync'`), each run as a child kit
  process ahead of the verb. It runs once per verb invocation, if any selected target declares it
  (with `--affected` or `--staged`, among the targets that run); a step several targets share runs once.
  A failing `before` step stops the run. For `deploy`, the steps run ahead of each target's deploy.
- `mute` is a regular expression source, or a list of them: child-output lines that match are dropped
  from the step tree, failure output and `--json`, as `ctx.builtin(…, { mute })` does
  ([Commands](commands.md)). `test: { mute: 'built with -gmodules' }`. In `kit dev` and `kit deploy` the
  lines are filtered before they print; a muted `kit dev` of one target is prefixed like several. A muted `deploy` or `dev` runs without an
  attached terminal (stdin is not forwarded, stderr is folded into the filtered stream), so a command that
  prompts can't be answered: mute only commands that run unattended. Each entry must be non-empty.
- `dev` also takes `watch` and `ready`, for a server that needs a compiler running beside it:
  `dev: { watch: 'bun run build:watch', ready: { file: 'dist/index.js' } }`. `watch` is a shell command
  or a list, started first in the target's `dir` (a Gradle task name is not resolved: write
  `./gradlew …`). `run` stays the kind's default (`wrangler dev`) unless set. `ready` holds `run` back
  until `file` (relative to `dir`) exists or a watcher prints a line matching `line` (a regex source);
  `timeout` is in seconds, default 120. See [Dev: `watch` and `ready`](verbs.md#dev-watch-and-ready).

**`build.release`.** `kit build <target> --release` (and `--apk`) on a `gradle` or `kotlin` target runs the
kind's release build, whatever `build` says: a debug `build: ':android:assembleDebug'` stays the debug
build. `build: { release: '<task or command>' }` names the release build instead. A successful `gradle`
release build prints the newest `outputs/bundle/release/*.aab` (`apk/release/*.apk` for `--apk`) under the
release module; on `kotlin`, `--apk` prints the `.apk` under `build/tasks/_<module name>_buildAndroidRelease/`.
`--json` adds `artifact`, and `artifactCopy` on `gradle` when `release.android.artifact` is set (a `kotlin`
`--apk` makes no copy, and a `kotlin` `--release` adds neither field); a `kotlin` `--apk` adds `signing`
(`secrets` or `module`). `--apk` fails when the APK is `*-unsigned.apk` or carries no signature; see
[A local release APK](releases.md#a-local-release-apk). On `kotlin`, a `build: false` or `build.release`
override is not the kind's release build: kit runs it as it did before and reads no secrets and adds no fields. A `--release` run of a target whose `build` is set and has no `build.release` warns on
stderr that `build` was not run.

**`--env`.** With `envs` declared, `kit dev api --env staging` passes the env to the kind's default
command and sets `KIT_ENV` for every command of that target. An unknown env is a usage error.

### Kind defaults

| Kind      | lint            | format          | test            | build                               | dev                           | deploy            |
| --------- | --------------- | --------------- | --------------- | ----------------------------------- | ----------------------------- | ----------------- |
| `gradle`  | `spotlessCheck` | `spotlessApply` | `kitHostTest`   | `build`                             |                               |                   |
| `kotlin`  | `ktlint`        | `ktlint -F`     | `./kotlin test` | `./kotlin build`                    |                               |                   |
| `worker`  |                 |                 | `test` script   | `wrangler deploy --dry-run`         | `wrangler dev`                | `wrangler deploy` |
| `vite`    |                 |                 | `test` script   | `build` script                      | `dev` script                  | `deploy` script   |
| `astro`   |                 |                 |                 | `build` script                      | `dev` script                  | `deploy` script   |
| `package` | `lint` script   | `format` script | `test` script   | `build` script                      |                               |                   |
| `docker`  |                 |                 |                 | `docker build -t <name>-<target> .` | `docker run --rm -it <image>` |                   |
| `custom`  |                 |                 |                 |                                     |                               |                   |

- `worker`, `vite`, `astro` and `package` run the target's `lint`, `format`, `typecheck` and `test`
  scripts when its `package.json` has them; the tables above list only the other defaults. `astro`
  `typecheck` with no such script runs `astro check`, unless `workspace.typecheck` is set (it has no
  `lint` default of its own: `astro check` is the type check, and takes no file list, so `--staged`
  runs it whole). `package` is a plain TS or Bun package: each verb runs the script of the
  same name when there is one, nothing otherwise. Config on the target still wins.
- When `workspace.<verb>` is set (and not `false`), the JS kinds get no script default for that verb: the
  workspace command already covers every target. A value on the target still runs. `gradle` and `kotlin` are
  unaffected.
- `kitHostTest` is a task kit registers in every Gradle project through an init script
  (`--init-script`, shipped in the package): it runs every JVM/host `Test` task of the project except
  `Release` variants (`test` and `testDebugUnitTest` on Android and JVM modules, `testAndroidHostTest`
  and `jvmTest` on Kotlin Multiplatform ones), never connected/device or Kotlin/Native simulator tasks.
  A KMP module has no `test` task, so `kit test -m <module>` runs `:module:kitHostTest` too. A configured
  `test` value and `-p <platform>` run exactly what they name, without the init script.
- `kit preview <target>` is not a verb: it serves the production build of one `worker`, `vite`, `astro`,
  `package` or `custom` target by running its `preview` package script ([Preview](verbs.md#preview)), or renders the Compose previews of
  a `gradle` or `kotlin` target ([Compose previews](compose-previews.md)).
- The other kinds have no `typecheck` default: set it on the target or in `workspace`.
- "script" is the `package.json` script of that name in the target's dir, run with the detected package
  manager; a missing script means the verb is skipped. `wrangler` and `astro` run through the package
  manager's exec.
- A Worker built by Vite (the Cloudflare Vite plugin) is `kind: 'vite'` with a wrangler config in its
  dir, not `kind: 'worker'`: it keeps the `build`, `dev` and `deploy` scripts, and still counts as a
  worker target, so preview, rollback, logs, secrets and D1 work for it ([Cloudflare](cloudflare.md)).
- `worker` `dev` and `deploy` add `--env <env>`; `astro` deploy runs the `deploy:<env>` script.
- `kit build --release` with no target (or several) builds the one `gradle` or `kotlin` target in the
  selection for release and the others as usual; with more than one native target it is refused.
- `kit build <target> --release` on `gradle` runs `<project path>:bundleRelease` (`assembleRelease` for an
  APK); on `kotlin`, `./kotlin package -m <module name>` (`--apk`: `./kotlin build -m <module name> -p android -v release`, signed from `ANDROID_KEYSTORE_*`). Both need `release.android.module`,
  and take the name from it as [Modules](#modules) describes.
- `kotlin` lint covers `**/*.kt` and `**/*.kts` outside `build/` and `node_modules/`; with `--staged`,
  only the staged Kotlin files.

### Modules and platforms

`kit build` and `kit test` take `-m, --module` and `-p, --platform` (both repeatable) and turn them into
whatever the project's build tool wants, so the same command works in a Gradle and a Kotlin toolchain repo:

```sh
kit build -m core -p jvm
kit test -m core -m data -p jvm -p iosSimulatorArm64
kit test client -p jvm -- --rerun-tasks
```

Arguments after `--` go to the build tool. With Gradle, use `--rerun-tasks` to force a fresh run: kit
hands every test task to one `./gradlew` call, and Gradle's `--rerun` applies only to the task just
before it.

|                            | Kotlin toolchain                | Gradle                                                     |
| -------------------------- | ------------------------------- | ---------------------------------------------------------- |
| `kit build -m core`        | `./kotlin build -m core`        | `./gradlew :core:build`                                    |
| `kit test -m core`         | `./kotlin test -m core`         | `./gradlew :core:test`                                     |
| `kit build -m core -p jvm` | `./kotlin build -m core -p jvm` | `./gradlew :core:compileKotlinJvm`                         |
| `kit test -m core -p jvm`  | `./kotlin test -m core -p jvm`  | `./gradlew :core:jvmTest`                                  |
| `-p android`               | `-p android`                    | `compileAndroidMain` (build), `testAndroidHostTest` (test) |

- A module is its name, its directory (`libs/data`) or a Gradle project path (`:libs:data`); the name the
  build tool gets follows the [Modules](#modules) rule.
- Only `gradle` and `kotlin` targets run, and the workspace does not. Naming a target of another kind with
  either flag is a usage error.
- The kind's command runs even when the target overrides `build` or `test`: an override is a shell command
  kit cannot add a module to.
- On Gradle, a platform is a Kotlin Multiplatform target name: `<platform>Test` and
  `compileKotlin<Platform>`. `android` is the `com.android.kotlin.multiplatform.library` target. For
  anything else (an Android application's `testDebugUnitTest`), pass the task: `kit gradle :app:testDebugUnitTest`.
- Neither flag combines with `--release` or `--apk`.

#### Test lists on other hosts

A `gradle` target's `test` may be a list of Gradle tasks shared with CI. Where the host is not macOS, kit
drops the Apple tasks with an explicit architecture (`iosSimulatorArm64Test`, `iosX64Test`,
`iosArm64Test`, `macosArm64Test`, `macosX64Test`, and the tvOS and watchOS equivalents) and runs the
rest. It prints `<target>: skipped <tasks> (<reason>)` on stderr, and `--json` lists them under `skipped`
(`{ target, tasks, reason }`). If every task is dropped, the target's test is skipped. On macOS the list
runs whole. Aggregates (`iosTest`, `allTests`), command strings, the default `test`, and an explicit `-p`
are never filtered.

## `workspace`

Repo-wide commands, run from the repo root. Use it for tools that cover the whole tree (Biome, `tsc -b`).

```ts
workspace: {
  prepare: 'bun run codegen',
  lint: 'biome check',
  format: 'biome check --write',
  typecheck: 'tsc -b',
},
```

| Field                                                           | Type    | Meaning                                                                                         |
| --------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------- |
| `lint`, `format`, `typecheck`, `test`, `build`, `dev`, `deploy` | command | Run for that verb, as a group named `workspace`. `lint` and `format` also take `{ run, files }` |
| `prepare`                                                       | command | Run before `lint`, `typecheck`, `test` and `build` whenever the workspace runs (codegen)        |

The workspace runs when no target is named, when `workspace` is named (`kit lint workspace`), or when a
named target is of kind `worker`, `vite`, `astro` or `custom`. With `--staged`, `lint` and `format` get
the staged files appended. With `--affected`, it runs whenever anything changed.

A `workspace` verb command also replaces the package-script default of `worker`, `vite`, `astro` and
`package` targets for that verb (see [Targets](#targets)): no `lint: false` per target is needed. Targets
that set the verb themselves still run it.

**`{ run, files }`.** `workspace.lint` and `workspace.format` also take `{ run, files }`, for a tool that
covers some files (ktlint over Kotlin) rather than every target:
`lint: { run: 'ktlint', files: ['**/*.kt', '!**/build/**'] }`. `run` is a string or list as above; `files`
are dirs or globs as in a target's `paths`, `!` exclusions included.

- With `--staged`, the command gets only the staged files that match `files` and is skipped when none do.
  Without `--staged` it runs as written.
- With `files` set, the command does not replace the package-script default: the targets' own `lint` or
  `format` scripts run too. A whole-tree workspace tool plus per-target `lint` scripts therefore both run,
  so set `lint: false` on a target the workspace tool already covers. A string value, or `{ run }` with no
  `files`, keeps the rule above.

## `codegen`

Committed generated code: kit runs the generator and fails when its output is not what is committed.

```ts
codegen: {
  run: 'bun run scripts/codegen.ts',
  outputs: ['src/generated', 'schema/*.sql'],
},
```

| Field     | Type     | Meaning                                                                                     |
| --------- | -------- | ------------------------------------------------------------------------------------------- |
| `run`     | command  | The generator, run from the repo root by `kit codegen`                                      |
| `outputs` | string[] | Repo-relative paths or globs (git pathspecs) of the committed generated files. At least one |

- `kit codegen` runs `run`. `kit codegen --check` then exits 1 when an output differs from HEAD or is
  untracked, listing the files, with the hint to run `kit codegen` and commit the result. An output
  that git ignores is never reported.
- `kit check` does the same after lint and typecheck whenever `CI` is `true` or `1`; locally add
  `--codegen`. It is skipped with `--fix` and `--dry-run`, and when lint or typecheck already failed.
  A repo needs no extra workflow step.
- Without `codegen`, `kit codegen` exits 3 with a hint. `workspace.prepare` is separate: it runs
  before the verbs and does not check anything.
- A repo that already has `.kit/commands/codegen.ts` gets a conflict error with the built-in
  (a repo command needs `override: true` to share a built-in's path). Delete the command, move its
  command into `codegen.run`, list the generated files in `outputs`, and drop the workflow's
  `git diff --exit-code` step. Keep the file only with `override: true` when it does more than run the
  generator (it can call `ctx.builtin('codegen')`).
- `codegen.run` must use the same argv as the repo's types script: the `wrangler types` header embeds
  its arguments, so a different command writes a different header.
- `wrangler types` output differs between machines when wrangler reads `.dev.vars` (else `.env*`)
  beside the wrangler config for the secret names in `Env`. It does not when the wrangler config
  declares `secrets` (`secrets.required`) or the command passes `--env-file <committed file>`.
  When a drifted file has a wrangler header and neither is set, `kit codegen --check` says so.
  The `(hash: …)` in the header is a hash of the generated types, so there is nothing to ignore.

## `affected`

Changed files that select no target, for `--affected` and `kit affected`.

```ts
affected: {
  ignore: ['**/*.md', 'docs/**', '.claude/**', '.github/**', '!.github/workflows/ci.yml', 'apps/cli/**'],
},
```

| Field          | Type                 | Meaning                                                                                                                                                         |
| -------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ignore`       | string[]             | Dirs or globs, as in a target's `paths`, with `!` entries to keep a file. A match is dropped, not unclaimed                                                     |
| `dependencies` | `boolean \| 'claim'` | Default `true`: a change in a workspace package a target depends on also selects it, never fewer targets. `'claim'`: only dependents are selected. `false`: off |

- Without `ignore`, a changed file no target claims (workflow, lockfile, `kit.config.ts`) affects every
  target. List what should not: docs, agent files, workflows that build nothing.
- `--staged` ignores the list: pre-commit lint and format still see every staged file.

**Workspace dependencies.** For a target below the repo root, kit reads the `workspaces` of its install
root and finds the workspace packages it depends on: a dependency counts when its name is a workspace
package, whatever the version spec (`workspace:*`, `*`, a range), and `link:`, `file:` and relative specs
count too, transitively. `affected.dependencies` says what to do with them:

- `true` (default): a change in a dependency dir also selects the target (`--staged` included, and targets
  with `affected: { unclaimed: false }`). It is additive: the dir stays unclaimed, so a change there still
  selects every target as before. No config selects fewer targets than without the feature.
- `'claim'`: the dirs also count as claimed (like hand-written `paths`), so a change in a package selects
  only its dependents instead of every target. A package that the install root's own package.json depends
  on stays unclaimed (every target may reach it through the root), and so does one no target depends on.
  Blind spots: relative imports into a package, tsconfig `extends`, bundler aliases and `pnpm-workspace.yaml`
  are not seen; list those packages in `paths`. A target left out here is not tested in CI.
- `false`: off; selection uses `dir` and written `paths` only.

A `!` entry in `paths` still excludes from derived dirs. Nothing is derived for a target at the repo root
or for the built-in `kit` target.

A target at the repo root (`dir: '.'`) with at least one positive `paths` entry claims and is affected by
those paths only, plus any file no target claims, as for every target. Without `paths` it stays affected by
every change. `!` entries in `paths` exclude as usual.

A target can opt out of unclaimed files with `affected: { unclaimed: false }` (default `true`): it is then
selected only by files it claims (under its `dir` or matching `paths`, by the rules above), never because a
changed file belongs to no target (README, docs, `.github/**`). Unlike `affected.ignore`, which drops
files for every target, this changes one target. A root target (`dir: '.'`) claims nothing without a
positive `paths` entry, so `unclaimed: false` there is a config error. kit's own files are unclaimed
too: `kit.config.ts`, the kit pin (`package.json`, or `.kit/package.json`) and its lockfile no longer
select such a target, so list them in its `paths` when a change to them must run it.

When a change to the kit pin itself must run such a target, list the entry `@jordond/kit` in its `paths`.
kit adds that entry to the changed files when a line naming `@jordond/kit` changed in the root or
`.kit/` `package.json` or lockfile (bun.lock, bun.lockb, pnpm-lock.yaml, yarn.lock, package-lock.json);
a changed `bun.lockb`, or a file the GitHub compare API gives no patch for, counts as changed. Only targets
listing the entry are selected by it, and it never counts as an unclaimed file. A config where no target lists it is unaffected: the entry is added only when one does. It alone never runs the workspace commands or selects a root target. `--staged` never has it.

```ts
targets: {
  app: {
    kind: 'kotlin',
    dir: '.',
    paths: ['mobile/**', 'libs.versions.toml', '.github/workflows/ci.yml', '.kit/kit.config.ts', '@jordond/kit'],
    affected: { unclaimed: false }, // a README or docs change never selects the app
  },
  admin: { kind: 'vite', dir: 'admin' },
},
```

## `env`

One `.env` per repo; this block says what it holds and where each key goes.

```ts
env: {
  schema: '.kit/env.ts',
  outputs: {
    'apps/api/.dev.vars': { pick: ['API_SECRET', 'PUBLIC_URL'], vars: { ENVIRONMENT: 'dev' } },
    'apps/admin/.dev.vars': { rename: { X_INTERNAL_SECRET: 'API_SECRET' } },
  },
  workerSecrets: {
    api: ['API_SECRET'],
    edge: ['API_SECRET', { name: 'AUDIO_PROVIDER_API_KEY', optional: true }],
  },
  githubSecrets: ['DEPLOY_TOKEN'],
},
```

| Field                   | Type                                                             | Meaning                                                                                                                                                             |
| ----------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`                | `string`                                                         | Module exporting a zod object (default export or `schema`) that declares each key                                                                                   |
| `outputs`               | `Record<path, { pick?, rename?, vars?, format? } \| { base64 }>` | Files `kit env sync` renders from `.env`, in `.dev.vars` format (`.properties` paths as properties), mode 0600                                                      |
| `outputs.<path>.pick`   | `string[]`                                                       | Keys written under their own name                                                                                                                                   |
| `outputs.<path>.rename` | `Record<string, string>`                                         | `{ OUTPUT_NAME: 'SOURCE_KEY' }`                                                                                                                                     |
| `outputs.<path>.vars`   | `Record<string, string>`                                         | Static lines for local dev; never pushed anywhere                                                                                                                   |
| `outputs.<path>.base64` | `string`                                                         | `.env` key whose base64-decoded bytes are the whole file ([Files from a value](env.md#files-from-a-value)); takes no other field                                    |
| `outputs.<path>.format` | `'dotenv' \| 'properties'`                                       | Line format; default `properties` for a path ending `.properties`, else `dotenv`                                                                                    |
| `workerSecrets`         | `Record<target, (string \| { name, optional? })[]>`              | Keys `kit env push` sends to that worker with `wrangler secret put`; `optional: true` makes a missing one a warning in `kit env check --workers` and a skip in push |
| `githubSecrets`         | `Secret[]` or `{ repo?, environments?, bundles? }`               | Secrets `kit env push` sends with `gh secret set`; a list is the repo level                                                                                         |

`githubSecrets` in its object form ([GitHub environments and bundles](env.md#github-environments-and-bundles)):

| Field                 | Type                                  | Meaning                                                                                                                       |
| --------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `repo`                | `Secret[]`                            | Repo-level secrets                                                                                                            |
| `environments.<name>` | `Secret[]`                            | Secrets of that GitHub environment (`gh secret set NAME --env <name>`); it must exist                                         |
| `bundles.<NAME>`      | `{ pick?: string[]; match?: string }` | One secret made of several `.env` lines (`KEY=value`, newline-terminated); list `NAME` in a scope                             |
| `Secret`              | `string` or `{ name, from }`          | A `.env` key sent under its own name, a bundle's name, `'@release'` (the release secrets), or `name` with the value of `from` |

- An output with neither `pick` nor `rename` gets every schema key. Lines are written in `vars`, `pick`,
  `rename` order. A blank value is written as a commented `# KEY=`.
- Without `schema`, the keys are those named in `outputs`, `workerSecrets` and `githubSecrets` (`from`
  sources and bundle `pick`s included): all optional, all secret, no validation.
- In the schema, a key is secret unless marked `.meta({ secret: false })`, and `kit env rotate` only
  takes keys with `.meta({ generate: 'hex' | 'base64url' | 'uuid' })`:

  ```ts
  // .kit/env.ts
  import { z } from 'zod'

  export default z.object({
    API_SECRET: z.string().min(32).meta({ generate: 'hex' }),
    SESSION_KEY: z.string().meta({ generate: 'base64url', length: 48 }),
    PUBLIC_URL: z.url().meta({ secret: false }),
    DEPLOY_TOKEN: z.string(),
  })
  ```

## `cloudflare`

```ts
cloudflare: {
  accountId: 'from-wrangler',
  d1: {
    main: { name: 'app-db', target: 'api', default: true, seed: 'apps/api/seed.sql' },
    analytics: { name: 'app-analytics', target: 'analytics' },
  },
},
```

| Field              | Type      | Meaning                                                                                                                                                                            |
| ------------------ | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accountId`        | `string`  | Pinned as `CLOUDFLARE_ACCOUNT_ID` for every wrangler command. A literal id, `'from-wrangler'` to read `account_id` from a worker target's wrangler config, or `'from-env'` (below) |
| `d1.<key>.name`    | `string`  | The D1 database name                                                                                                                                                               |
| `d1.<key>.target`  | `string`  | The worker target that binds it; must be a key of `targets`                                                                                                                        |
| `d1.<key>.default` | `boolean` | Used when `kit db` gets no `--db` and several are configured. At most one                                                                                                          |
| `d1.<key>.seed`    | `string`  | SQL file `kit db seed` runs                                                                                                                                                        |

`<key>` is what `--db` takes.

### `accountId: 'from-env'`

For a repo that keeps the account id out of git. kit reads `CLOUDFLARE_ACCOUNT_ID` from the repo's
`.env` and from the shell, and pins it as the other two forms do.

kit fills the environment from `.env` only where the shell left a variable unset, so an id exported
for another project would win, and wrangler would act on that account. A command that reaches the
account therefore refuses (exit 3, nothing run) when:

- no id is set: neither `.env` nor the shell has a non-blank `CLOUDFLARE_ACCOUNT_ID`;
- the shell and `.env` name different ids.

The message names the command and the sources, never the ids. One source alone, or two that agree,
is the account.

| Reaches the account                                          | Stays local                                   |
| ------------------------------------------------------------ | --------------------------------------------- |
| `kit deploy`                                                 | `kit deploy --dry-run`                        |
| `kit logs`, `kit wrangler`                                   | their `--help`, wrangler's own included       |
| `kit release rollback`, `--dry-run` included                 | the other `kit release` commands (the stores) |
| `kit env push` with a worker to push to                      | `kit env push --github` / `--env` alone       |
| `kit env rotate --push`                                      | `kit env rotate`                              |
| `kit db backup\|exec\|list\|migrate\|restore\|seed --remote` | the same without `--remote`, `kit db reset`   |

Everything else (`kit dev`, `build`, `test`, `--help` of any command) never refuses. A local command
pins the id when there is one and runs unpinned when there is none or the two disagree.

A command is on the left because its definition says so (`remote`), and a repo command marks itself
the same way: see [commands.md](commands.md#reaching-the-cloudflare-account). With a literal id or
`'from-wrangler'`, a repo command marked `remote` gets the account pinned before it runs, and
`'from-wrangler'` without an `account_id` in the worker's wrangler config exits 3 there. Built-ins keep
pinning where they run wrangler (a `--dry-run`, or a usage error, comes first), so nothing about them
changed.

## `app`

The debug app that `kit app`, `kit qa` and `kit shots` build, install and launch. Every field falls back
to `release.*`, so a repo with a `release` block usually needs no `app` block.

```ts
app: {
  ios: { bundleId: 'app.example', project: 'ios/iosApp.xcodeproj', scheme: 'iosApp' },
  android: { packageName: 'app.example', module: ':android' },
},
```

| Field                 | Falls back to                 | Meaning                                                                                                           |
| --------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `ios.bundleId`        | `release.ios.bundleIds[0]`    | Bundle id to install and launch                                                                                   |
| `ios.project`         | `release.ios.project`         | `.xcodeproj` or `.xcworkspace`                                                                                    |
| `ios.scheme`          | `release.ios.scheme`          | Xcode scheme                                                                                                      |
| `ios.module`          | the dir holding `project`     | Kotlin toolchain only: the iOS app [module](#modules)                                                             |
| `ios.teamId`          | `release.ios.teamId`          | Apple team that signs a build for a physical iPhone or iPad; unset keeps the project's own team (xcodebuild only) |
| `android.packageName` | `release.android.packageName` | Application id                                                                                                    |
| `android.module`      | `release.android.module`      | The app [module](#modules): its directory, or a Gradle project path                                               |

A field set in neither place is a config error (exit 3) when a command needs it.

### Modules

`release.android.module`, `app.android.module` and `app.ios.module` say where a module of the native
build is. kit works out what the build tool calls it, so the two never have to match:

```ts
module: 'mobile/android'                          // the directory, relative to toolchain.root or gradle.root
module: ':apps:android'                           // a Gradle project path: the directory apps/android
module: { path: 'apps/phone', name: 'android' }   // the directory, and the name stated
```

| Build            | Directory                                         | Name given to the build tool                                                 |
| ---------------- | ------------------------------------------------- | ---------------------------------------------------------------------------- |
| Kotlin toolchain | `<toolchain.root>/<path>`, where `module.yaml` is | The directory's basename: `mobile/android` is `./kotlin … -m android`        |
| Gradle           | `<gradle.root>/<path>`; `:a:b` is the path `a/b`  | The project path: `:apps:android`, and `apps/android` is `:apps:android` too |

The module can sit at any depth. Set `name` only when the rule gives the wrong answer: a Gradle project
whose directory is remapped in `settings.gradle.kts` (`{ path: 'apps/android', name: ':app' }`), or a
toolchain module the toolchain does not name after its directory. `./kotlin show modules` prints the
toolchain's names.

Every command reads both through one resolver: `module.yaml` (version drift, `kit version bump`, the
release build) comes from the directory, and `-m`, the Gradle task prefix and the toolchain's
`build/tasks/_<name>_*` output dirs come from the name. `app.ios.module` defaults to the directory holding
the Xcode project. When a toolchain module's `module.yaml` is missing, the error names the path checked,
the `-m` name and the config key, and lists the modules in `project.yaml`.

## `devices`

```ts
devices: {
  ios: { simulators: { 'shots-iphone': 'iPhone 17 Pro Max' } },
  android: { emulatorArgs: ['-feature', '-HardwareDecoder'], avds: { shots_pixel: 'pixel_9_pro_xl' } },
},
```

| Field                  | Type                          | Meaning                                                                                                                                                                            |
| ---------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ios.simulators`       | `Record<string, string>`      | Simulator name to device type, used when kit creates a missing simulator of that name. The type is a `simctl list devicetypes` name (any case) or identifier (`iPhone-17-Pro-Max`) |
| `android.avds`         | `Record<string, string>`      | AVD name to avdmanager device id (`pixel_9_pro_xl`), used when kit creates a missing AVD of that name; the system image is still the Play image                                    |
| `android.emulatorArgs` | `string[]` (no empty strings) | Extra arguments after `emulator -avd <avd>`, for every command that boots the emulator                                                                                             |

A simulator that does not exist is created as its `ios.simulators` type on the newest installed iOS runtime
that supports it; an unknown type (exit 3), a type of the wrong family for the target (`ipad` needs an iPad
type, exit 3) or no runtime that supports it (exit 4) fails before anything is created. Without an entry, a
missing simulator whose name is itself a device type name (`--device "iPhone 17 Pro Max"`) is created as that
type; any other name gets the newest, largest iPhone or iPad. A simulator or AVD that already exists is used
as it is, whatever its type; when its type differs from the configured one kit warns and names the fix
(`xcrun simctl delete <name>`, `avdmanager delete avd -n <name>`), and never deletes it.

Commit what every machine needs here; `KIT_EMULATOR_ARGS` adds this machine's, after these. kit picks
the AVD, so `-avd` and `@name` are refused.

## `maestro`

```ts
maestro: {
  dir: 'apps/client/maestro',
  version: '2.12.1',
  output: 'build/maestro',
  devices: { ios: 'iPhone 17 Pro Max', ipad: 'iPad Pro 13-inch (M4)', android: 'Pixel_9_Pro' },
  suites: {
    qa: { tags: ['smoke'], fixture: 'portland', env: { LOCALE: 'en' } },
    shots: { tags: ['appstore'], fixture: 'portland', screenshots: 'brand/screenshots' },
    'shots-full': { extends: 'shots', stages: [['appstore', 'appstore-full'], ['appstore-onboarding']] },
    nightly: { extends: 'qa', stages: [['smoke'], ['regression']], fixture: false },
  },
},
```

| Field                              | Type                    | Default         | Meaning                                                          |
| ---------------------------------- | ----------------------- | --------------- | ---------------------------------------------------------------- |
| `dir`                              | `string`                | required        | Dir holding `config.yaml` and the flows                          |
| `version`                          | `string`                |                 | Maestro CLI version: `kit doctor` compares it, CI installs it    |
| `output`                           | `string`                | `<dir>/output`  | Where Maestro writes its run dirs (`<output>/<target>-<suite>/`) |
| `devices.ios` / `ipad` / `android` | `string`                | newest, largest | Simulator or AVD name to boot when nothing is running            |
| `suites`                           | `Record<string, suite>` | `qa`, `shots`   | Named runs                                                       |

A suite:

| Field         | Type                        | Meaning                                                                                                                                                             |
| ------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `extends`     | `string`                    | Another suite (configured or built-in) whose fields this one starts from                                                                                            |
| `tags`        | `string[]`, at least one    | Flow tags run in one Maestro invocation                                                                                                                             |
| `stages`      | `string[][]`, at least one  | Tag sets run as separate invocations, in order; replaces `tags`                                                                                                     |
| `fixture`     | `string \| false`           | Fixture loaded before the flows; `false` loads none                                                                                                                 |
| `statusBar`   | `boolean`                   | Pin the status bar to 9:41 first                                                                                                                                    |
| `screenshots` | `string`                    | Dir the `takeScreenshot` PNGs are copied to, under `<target>/`                                                                                                      |
| `env`         | `Record<string, string>`    | Extra `-e KEY=VALUE` for the flows; `PLATFORM` is always set                                                                                                        |
| `device`      | `string`                    | Simulator or AVD the suite runs on, booted when not running; beats `maestro.devices.<target>`, and `--device` beats it                                              |
| `posture`     | `'folded' \| 'unfolded'`    | Android: `adb emu fold\|unfold` on a foldable emulator before the install; a physical device is left as it is, with a warning                                       |
| `orientation` | `'portrait' \| 'landscape'` | Android: turn an emulator by its sensor (`adb emu rotate`) before the install, after `posture`; a large screen obeys it where Maestro's `setOrientation` is ignored |

Built-in suites exist without config, and a configured suite of the same name starts from them:

| Suite        | Run by             | Defaults                                                                       |
| ------------ | ------------------ | ------------------------------------------------------------------------------ |
| `qa`         | `kit qa`           | `tags: ['smoke']`                                                              |
| `shots`      | `kit shots`        | `tags: ['screenshots']`, `statusBar: true`, screenshots in `<dir>/screenshots` |
| `shots-full` | `kit shots --full` | none: define it, usually with `extends: 'shots'`                               |

`--suite <name>` runs any other suite.

`kit add maestro` writes the starter flows directory at `maestro.dir` (or adds the block to this file when
it is missing), with a smoke flow tagged like the first stage of the `qa` suite. The reusable workflow
`.github/workflows/mobile-qa.yml` runs `kit qa` in CI: it installs Maestro at `maestro.version`, collects
`maestro.output` (default `<dir>/output`) as an artifact, and passes `devices.android.emulatorArgs` to the
emulator it boots (its `emulator-args` input adds `KIT_EMULATOR_ARGS`, `device-timeout-ms` sets
`KIT_DEVICE_TIMEOUT_MS`), and honours `maestro.devices` when it boots a device. See [Maestro in CI](maestro.md#maestro-in-ci).

## `fixtures`

App state replayed onto a device (`kit fixture load`) or captured from it (`kit fixture dump`).

```ts
fixtures: {
  dir: 'apps/client/fixtures',
  files: [
    { from: 'app_database.db', ios: 'Documents/databases/', android: 'databases/', sqlite: true },
    { from: 'settings.json', ios: 'Documents/', android: 'files/' },
    { from: 'entry_photos/', ios: 'Documents/entry_photos/', android: 'files/entry_photos/' },
  ],
  clear: { ios: ['Library/Caches'], android: ['cache', 'code_cache'] },
  prepare: 'apps/client/fixtures/rebase.sh',
},
```

| Field                         | Type                | Meaning                                                                      |
| ----------------------------- | ------------------- | ---------------------------------------------------------------------------- |
| `dir`                         | `string`            | Dir holding one sub-dir per fixture: `<dir>/<name>/`                         |
| `files`                       | array, at least one | What travels                                                                 |
| `files[].from`                | `string`            | A file, or a dir (trailing `/`), inside the fixture                          |
| `files[].ios`                 | `string`            | Destination dir inside the simulator's data container                        |
| `files[].android`             | `string`            | Destination dir inside the app's data dir                                    |
| `files[].sqlite`              | `boolean`           | A SQLite database: its WAL is checkpointed on dump                           |
| `clear.ios` / `clear.android` | `string[]`          | Dirs removed after a load, relative to the container / data dir              |
| `prepare`                     | `string`            | Script run on the staged copy before it is pushed; cwd is the staged fixture |

`prepare` gets `KIT_FIXTURE`, `KIT_FIXTURE_DIR`, `KIT_PLATFORM` and `KIT_ROOT`. A dump replaces the whole
fixture dir, so files not listed in `files` do not survive it.

## `shots`

Store screenshot export: `kit shots export` renders the raw shots into the store listing dirs.

```ts
shots: {
  project: 'brand/studio.json',
  raw: 'brand/screenshots',
  fonts: [{ family: 'Nunito', file: 'brand/fonts/nunito.woff2', weight: '400 800' }],
  brand: { mark: 'brand/logo.svg', wordmark: 'brewd', color: '#2c1e14', font: 'Nunito' },
  sets: { ios: 'iphone-6.9', ipad: 'ipad-13', android: 'phone' },
  presets: { sand: { background: { primaryColor: '#f4ecd8' }, headline: { color: '#2c1e14' } } },
  palette: { ink: '#2c1e14', sand: '#f4ecd8' },
},
```

| Field                 | Type                                           | Default                                         | Meaning                                                                                                                                                                                                                |
| --------------------- | ---------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project`             | `string`                                       | required unless `pages` or `slides` is set      | The saved project JSON (slides, text, frames). `studio` and `migrate` exit 3 without it, and so does `kit shots export` without `slides`                                                                               |
| `raw`                 | `string`                                       | the `shots` suite's screenshots dir             | Dir holding the raw shots, `<raw>/<target>/…`. Required when `project` or a slide's `shot` is set and there is no `maestro` block                                                                                      |
| `slides[].name`       | `string`                                       |                                                 | Names the slide in messages and in the exported file. Letters, digits, `.`, `_`, `-`; unique. `slides` and `project` cannot both be set                                                                                |
| `slides[].file`       | `string`                                       |                                                 | The slide's HTML file, relative to the repo root, not under a dot dir                                                                                                                                                  |
| `slides[].shot`       | `string`                                       | none                                            | The raw shot the slide shows, a file name in `<raw>/<target>/` (`.png` added when it has no extension)                                                                                                                 |
| `slides[].background` | `string`                                       | `#ffffff`                                       | Hex colour the PNG is flattened onto where the page is transparent                                                                                                                                                     |
| `suites`              | `string[]`                                     | `['shots']`                                     | The `maestro.suites` entries `kit shots <target>` runs in order, on one build                                                                                                                                          |
| `fonts[].family`      | `string`                                       |                                                 | Family name the slides use                                                                                                                                                                                             |
| `fonts[].file`        | `string`                                       |                                                 | woff2 or ttf                                                                                                                                                                                                           |
| `fonts[].weight`      | `string`                                       |                                                 | A CSS weight or range (`'400 800'`)                                                                                                                                                                                    |
| `brand.mark`          | `string`                                       |                                                 | svg or png drawn on slides that show the lockup                                                                                                                                                                        |
| `brand.wordmark`      | `string`                                       |                                                 | The word drawn beside the mark                                                                                                                                                                                         |
| `brand.color`         | `string`                                       |                                                 | Lockup colour                                                                                                                                                                                                          |
| `brand.font`          | `string`                                       | the slide's headline family                     | Font family of the wordmark and badges                                                                                                                                                                                 |
| `sets.ios`            | `'iphone-6.9' \| 'iphone-6.5' \| 'iphone-6.3'` | `iphone-6.9`                                    | Export size for iPhone                                                                                                                                                                                                 |
| `sets.ipad`           | `'ipad-13'`                                    | `ipad-13`                                       | Export size for iPad                                                                                                                                                                                                   |
| `sets.android`        | `'phone'`                                      | `phone`                                         | Export size for Android                                                                                                                                                                                                |
| `pages[].name`        | `string`                                       |                                                 | Names the page on the command line and in the default file name. Letters, digits, `.`, `_`, `-`; unique                                                                                                                |
| `pages[].file`        | `string`                                       |                                                 | The HTML file, relative to the repo root, not under a dot dir. The whole repo root is served while it renders                                                                                                          |
| `pages[].width`       | `number`                                       |                                                 | PNG width in pixels                                                                                                                                                                                                    |
| `pages[].height`      | `number`                                       |                                                 | PNG height in pixels                                                                                                                                                                                                   |
| `pages[].scale`       | `number`                                       | `2`                                             | Device scale factor (1 to 4). The page is laid out at `width / scale` by `height / scale`, so both must be multiples of it, and `width / scale` at least 500                                                           |
| `pages[].downscale`   | `number`                                       | none                                            | Integer 2 to 4. kit renders at `width` by `height`, then box-filters down: the PNG is `width / downscale` by `height / downscale` (both must divide evenly; the default file name uses that size). Still RGB, no alpha |
| `pages[].background`  | `string`                                       | `#ffffff`                                       | Hex colour the PNG is flattened onto where the page is transparent                                                                                                                                                     |
| `pages[].out`         | `string`                                       | `build/shots-pages/<name>-<width>x<height>.png` | The PNG, relative to the repo root                                                                                                                                                                                     |
| `presets`             | `Record<string, StyleRules>`                   | none                                            | Style presets the editor offers after its own. The rules are checked with the same strict schema as the project's `style`, so a misspelt key warns with its path                                                       |
| `palette`             | `string[] \| Record<string, string>`           | none                                            | Hex colours (`#rgb`, `#rrggbb`, `#rrggbbaa`) shown as swatches beside every colour control in the editor; a map gives each swatch a name                                                                               |

Every font family a slide names must be in `fonts` (CSS generics aside), or export stops with exit 3.
Output goes to `release.ios.metadata/../screenshots` and `release.android.metadata`.

### HTML slides

`shots.slides` lists HTML pages that `kit shots export` renders for every set and locale in place of the
slides of `project`. kit picks each set's scale (the largest that divides both sides and keeps the viewport
at least 500 CSS px wide) and tells the page its set, target, locale and raw shot. See
[Store screenshots](shots.md#html-slides).

### Foldable screenshots

`shots.foldable.slides` are HTML slides for Play's foldable screenshots, beside the phone ones. Each has
`name`, `file`, `shot` and `background` as `slides` does, and an `aspect`: `1:1`, `4:3`, `3:4`, `16:10`,
`10:16`, `16:9` or `9:16`. Play takes 3 to 8, at least one each of `1:1` (unfolded), `4:3` (unfolded) and
`10:16` (the outer screen); the config refuses anything else. `kit shots export` draws them for Play only,
whether the phone slides come from `project` or `slides`, at a fixed size per aspect, and writes
`<locale>/images/foldableScreenshots/NN_<name>.png`. Shots are looked up under `<raw>/android/`.

| Aspect  | Pixels    | Set          |
| ------- | --------- | ------------ |
| `1:1`   | 2048x2048 | `fold-1x1`   |
| `4:3`   | 2560x1920 | `fold-4x3`   |
| `3:4`   | 1920x2560 | `fold-3x4`   |
| `16:10` | 2560x1600 | `fold-16x10` |
| `10:16` | 1600x2560 | `fold-10x16` |
| `16:9`  | 2560x1440 | `fold-16x9`  |
| `9:16`  | 1440x2560 | `fold-9x16`  |

The Play Developer API has no foldable image type, so supply never uploads them: upload the dir by hand
in Play Console (Store listing, Foldable screenshots).

### Artwork pages

`shots.pages` lists HTML pages that are store artwork but not a framed screenshot, such as the App Store
product page header (3840x1646) and search results artwork (3840x2560). `kit shots pages` renders each with
headless Chrome and writes a PNG of exactly `width` by `height` with no alpha channel, which App Store
Connect requires. Upload the files by hand (Header and Search Results tab, or the Asset Library).

```ts
shots: {
  pages: [
    { name: 'header', file: 'brand/creative/header.html', width: 3840, height: 1646, background: '#f5e9d2' },
    { name: 'search', file: 'brand/creative/search.html', width: 3840, height: 2560, out: 'build/store/search-results.png' },
  ],
},
```

`downscale` renders larger and shrinks: `{ width: 2400, height: 1260, downscale: 2 }` writes a 1200x630
PNG (`og-1200x630.png`) averaged from the 2400x1260 shot, with kit's own box filter, so no ImageMagick step is
needed. The file is RGB without alpha and has no colour-profile chunk (Chrome writes none, and kit drops any
other), so an `-alpha off -colorspace sRGB` pass over a page's output changes nothing.

Headless Chrome makes no window narrower than 500 CSS px. A page whose `width / scale` is under that is a
config error that names the scale to use (`page store-phone: 1440 / 4 = 360 CSS px is narrower than headless
Chrome's 500 minimum; use scale 2`), and after load kit reads the page's `innerWidth` and `innerHeight` and
fails the render when they are not `width / scale` by `height / scale`.

Lay the page out at half the pixel size (1920x823 for the header at scale 2): Chrome shoots it at that
viewport and device scale factor, so a page that scrolls or overflows still gives the declared size.
kit serves the whole repo root, not just the page's dir, on `127.0.0.1` under a random path token, so relative
assets (`../brand/logo.svg`) load. A page can therefore read any file under the repo that is not under a dot
path (a `.env` or `.git` is never served); symlinks are resolved and one that leaves the repo or reaches a dot
path is refused. Only render pages you trust. The `file` itself must not sit under a dot dir (exit 3). The
`@font-face` rules for `shots.fonts` are added to every page, so a page can name those families without
declaring them. Chrome runs with a 5 second virtual time budget before the shot, which lets web fonts and
images load.

The command fails with exit 1, naming the page, when the PNG is not exactly the declared size, when alpha
remains after flattening, or when the page asked for a file the server refused or could not find (a broken
image or stylesheet link). A page's PNG is written only after it passes. A page's `out` must be inside the repo
(`--out <dir>` may name any dir), two pages may not write the same file, and no page may write over an HTML
source; each is exit 3, before Chrome starts.

### The project file

`shots.project` is a version 1 or a version 2 JSON file. Version 1 is the editor's file, one full slide
per screenshot, and keeps loading and exporting as before. Version 2 holds the rules once:

```jsonc
{
  "version": 2,
  "style": {
    "headline": { "fontFamily": "Baloo 2", "fontSize": 150, "color": "#2c1e14" },
    "device": { "position": "full-bleed", "scale": 0.85, "yOffset": 6 },
    "background": { "primaryColor": "#faf2e4", "secondaryColor": "#f1e1c7", "pattern": "warm-glow" },
    "brand": { "show": true, "position": "top-center" },
  },
  "targets": { "ipad": { "device": { "scale": 0.7 } } },
  "slides": [
    { "shot": "01-you.png", "headline": "Find your favorite cup of coffee" },
    {
      "shot": "02-map.png",
      "headline": "Every cafe you loved",
      "subheadline": "On one map",
      "style": { "device": { "yOffset": 2 } },
    },
  ],
  "locales": { "fr": { "you": { "headline": "Trouvez votre café préféré" } } },
}
```

| Key                                         | Meaning                                                                                                                      |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `style`                                     | Rules for every slide. Sections `headline`, `subheadline`, `badge`, `device`, `background`, `brand`, all optional, per field |
| `targets.<ios\|ipad\|android>`              | The same shape as `style`, for one target                                                                                    |
| `slides[].shot`                             | File name of the raw shot (`01-you.png`)                                                                                     |
| `slides[].headline`, `subheadline`, `badge` | The slide's text. `badge` is the badge text; `style.badge.enabled` shows it                                                  |
| `slides[].id`, `name`                       | Optional. See the derived fields                                                                                             |
| `slides[].style`, `slides[].targets`        | Rules for this slide, and for this slide on one target                                                                       |
| `locales`                                   | Text per locale and slide id, as in version 1                                                                                |

Every object is strict in version 2: a key kit does not know fails with its path (exit 3).

**Merge order.** A field resolves through kit's built-in style, `style`, `targets[target]`, the slide's
`style`, the slide's `targets[target]`, then (text only) `locales`. Objects merge by field; nothing merges
as an array.

**Derived, never stored.**

| Value                        | Comes from                                                                                                                                                                            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| order                        | Array position                                                                                                                                                                        |
| id                           | The shot name without its `NN-` prefix and extension (`01-you.png` is `you`), unless the slide sets `id`. Unique; the key into `locales`                                              |
| name (the file's slug)       | `name`, else the id                                                                                                                                                                   |
| frame type and corner radius | The target (`iphone-pro` 56, `ipad-pro` 24, `android-pixel` 48), unless `device.frameType` is `clay-minimal`, `frameless` or `glass-card`. `device.cornerRadius` overrides the corner |
| panorama index and count     | The slide's position and the number of slides                                                                                                                                         |

**Removed from version 1:** `platform`, `dimensionId`, `imageSrc`, `order`, text `id`, `letterSpacing`,
text `yOffset`, `background.blur`, `customNotes`, `savedAt` and `position: 'angled-3d'` (it always drew as
`bottom-peek`). `brand.show` and `brand.position` replace `showMascot` and `mascotPosition`.

**`kit shots migrate`** prints the version 2 file for the version 1 project. The value most slides share
becomes `style`, a slide that differs keeps its own, and values equal to the built-in style are left out.
Before anything is written, kit proves that every target and locale draws the same slides as before; a
difference is named by slide and field (exit 4). `--write` replaces `shots.project`; with `--dry-run` it
only proves. `--json` prints `{ dryRun, file, written, project }`. Keys of a version 1 file that kit does
not know are dropped.

**`kit shots studio`** `[--port <n>] [--no-open]` serves the screenshot editor from the built
`dist/shots-editor/` (a source checkout without it says to run `bun run build`, or `bun run dev:studio`
to work on it). The server listens on `127.0.0.1` only, on a port the OS picks unless `--port` is set, and
every route sits under a random token in the URL it prints; stop it with Ctrl+C. It reads `shots.project`,
`shots.raw`, `shots.fonts` and `shots.brand` from the config and edits `shots.project` only when that is a
version 2 file: a version 1 file is shown read-only with `kit shots migrate --write` to run first.

An edit writes one field at one scope and no other: **All slides** (`style`), **This target**
(`targets.<target>`, the target in focus), **This slide** (the slide's `style`) or **This slide on this
target** (the slide's `targets.<target>`). Each style control shows the layer its value comes from and a
reset for the current scope; writing a value equal to what the layers below give removes the override and
empty objects are dropped, so the file stays minimal. Text, shot and name belong to the slide whatever the
scope, and the text of the locale picked in the header goes under `locales`.

Edits autosave a moment after the last change, and Cmd/Ctrl+S saves at once. Each save is checked against
the version 2 schema (a rejected save shows the bad fields and keeps your edits) and written atomically;
if the file changed on disk since it was loaded the editor offers Reload (drop your edits) or Overwrite.
The page warns before it is closed with unsaved changes. A new slide is picked from the raw shots
(never copied from another slide), and a PNG can be uploaded into the raw dir of the target in focus;
replacing an existing file asks first. With no project file the editor offers one slide per raw shot and
writes the file only when you confirm.

**Presets and palette.** The Presets group of the panel lists kit's three built-in presets (`light`,
`dark`, `bold-colour`) and then those of `shots.presets`; a preset named like a built-in one replaces it.
Applying one is a single undoable edit that **replaces** the project's `style` (the All slides layer):
fields the preset does not name go back to the default, so a colour preset also clears fonts set there. It never touches `targets` or a slide's own overrides, which still win over it. A preset is a set of
style rules, the same shape as `style`:

```ts
presets: { sand: { background: { primaryColor: '#f4ecd8' }, headline: { color: '#2c1e14' } } },
palette: ['#2c1e14', '#f4ecd8', '#c97b31'],   // or { ink: '#2c1e14', sand: '#f4ecd8' } for named swatches
```

The palette is shown as swatches under every colour control; a click writes that colour at the current
scope.

**Export from the editor.** The Export button in the header picks the stores and a locale (or all of
them), saves any unsaved changes first, then runs the same code as `kit shots export` on the server. It
shows the progress, then how many files were written, removed or skipped, or the error `kit shots export`
would have printed. It does not pass `--allow-missing` or `--force`: a slide with no raw shot stops the
export, as on the command line.

**Overflow warnings.** After each edit the editor checks every slide for every locale and target, on a
small offscreen canvas while the browser is idle, and puts a warning on the filmstrip slide and on the
target column. Its tooltip names the locale, the target and the reason. Text overflows when the headline
wraps to more than 3 lines, when the text ends below the bottom of the canvas, or when the text pushes the
device down so that its top is past 55% of the canvas height (a device that sits low because of its
position or offsets is not flagged). The limits are in `editor/src/overflow.ts`.

**Actual size and drag to place.** The expand button on a target column draws that target at its export
resolution, one canvas pixel per screen pixel, in a scrollable view; the other columns keep fitting their
space. On a canvas, drag the device to set `device.xOffset` and `yOffset` (percent of the canvas, as in
the panel fields), scroll over it, or pinch, to set `device.scale`, and use the arrow keys on a focused
canvas to nudge by 0.5% (2% with Shift). The write goes to the current scope for the target you touched,
and a drag, or a burst of scrolling or key presses, is one undo step. The panel sliders follow along.

## `release`

```ts
release: {
  branches: ['main', 'release/*'],
  fastlaneDir: 'apps/client',
  notes: { maxLength: 500 },
  preflight: ['.kit/preflight/seed.ts'],
  buildValues: {
    ANDROID_STORE_KEY: { platforms: ['android'], match: '^goog_.+', hint: 'docs/store-key.md' },
    API_URL: { optional: true, match: '^https://' },
  },
  ios: {
    bundleIds: ['app.example', 'app.example.widget'],
    project: 'apps/client/ios/iosApp.xcodeproj',
    scheme: 'iosApp',
    output: 'App.ipa',
    teamId: 'TEAM123456',
    xcconfig: 'apps/client/ios/Configuration/Config.xcconfig',
    testflightGroups: { alpha: 'Internal QA', beta: 'Beta Testers' },
    phasedRelease: false,
    sentry: { org: 'my-org', project: 'ios' },
    metadata: 'apps/client/fastlane/metadata',
  },
  android: {
    packageName: 'app.example',
    module: ':android',
    prodRollout: 0.2,
    gates: [{ task: ':android:verifyBaselineProfile', tracks: ['beta', 'prod'] }],
    metadata: 'apps/client/fastlane/metadata/android',
  },
  services: {
    api: { versionKey: 'api', build: 'kit build api', deploy: 'kit deploy api' },
  },
},
```

| Field             | Type                 | Default                                               | Meaning                                                                                               |
| ----------------- | -------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `branches`        | `string[]` (globs)   | `['main', 'release/*']`                               | Branches a release may run from                                                                       |
| `fastlaneDir`     | `string`             | `gradle.root` or `toolchain.root`, then the repo root | Dir holding the app's one-line `fastlane/Fastfile`                                                    |
| `notes.maxLength` | positive integer     | `500`                                                 | Length Play release notes are clamped to                                                              |
| `preflight`       | `string[]`           |                                                       | `definePreflight` modules run before every mobile release                                             |
| `before`          | `string[]`           |                                                       | kit commands run before a mobile release builds, without the `kit` prefix, split on spaces, no quotes |
| `buildValues`     | `Record<name, rule>` |                                                       | Public values the app is built with, checked before a release build. See below                        |

### `release.buildValues`

A map of environment variable → rule, checked before `kit release` and `kit build --release` / `--apk` build
([Build values](releases.md#build-values)). `{}` is a value both platforms require.

| Field       | Type                                   | Default | Meaning                                                                                 |
| ----------- | -------------------------------------- | ------- | --------------------------------------------------------------------------------------- |
| `platforms` | `('ios' \| 'android')[]`, at least one | both    | Platforms whose release needs the value                                                 |
| `optional`  | `boolean`                              | `false` | May be unset or blank. A value that is set must still match                             |
| `match`     | `string`                               |         | Regex source tested on the trimmed value. Not anchored: write `^…$` for the whole value |
| `hint`      | `string`                               |         | Shown with a problem: where the value comes from, or the doc that says                  |
| `constant`  | Kotlin identifier                      | the key | Name of its constant with `buildConstants`                                              |

A key that [`env.schema`](#env) declares must also pass its rule there.

### `release.buildConstants`

Generate `buildValues` as Kotlin constants inside the build
([Constants from build values](releases.md#constants-from-build-values)). Run `kit release build-values` after
changing either.

| Field       | Type      | Default  | Meaning                                      |
| ----------- | --------- | -------- | -------------------------------------------- |
| `package`   | `string`  | required | Package of the generated objects             |
| `publicApi` | `boolean` | `false`  | Generate them `public` instead of `internal` |

### `release.ios`

| Field                              | Type                     | Required | Meaning                                                                                                                                                       |
| ---------------------------------- | ------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bundleIds`                        | `string[]`, at least one | yes      | The app first, then extensions (widgets). The first is the debug app's bundle id                                                                              |
| `project`                          | `string`                 | yes      | `.xcodeproj` or `.xcworkspace`                                                                                                                                |
| `scheme`                           | `string`                 | yes      | Xcode scheme                                                                                                                                                  |
| `output`                           | `string`                 | yes      | The `.ipa` kit writes, under `KIT_OUTPUT_DIR` or the repo root                                                                                                |
| `teamId`                           | `string`                 |          | Apple developer team id                                                                                                                                       |
| `xcconfig`                         | `string`                 |          | xcconfig holding `MARKETING_VERSION`. `kit version bump` rewrites it; releases and `kit doctor` fail when it differs from the TOML. Needs `versions.keys.ios` |
| `testflightGroups.alpha` / `.beta` | `string`                 |          | TestFlight group for that track. Default: the track name                                                                                                      |
| `phasedRelease`                    | `boolean`                |          | `prod`: release the approved version as Apple's 7-day phased release. Default `true`; `false` reaches every user at once                                      |
| `sentry`                           | `{ org, project }`       |          | Upload dSYMs to Sentry after the store upload, also when that upload fails after the build. Requires `SENTRY_AUTH_TOKEN`                                      |
| `metadata`                         | `string`                 |          | Store listing dir (deliver layout); screenshots sit in `screenshots/` next to it                                                                              |

### `release.android`

| Field         | Type                          | Required | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------- | ----------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packageName` | `string`                      | yes      | Application id                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `module`      | `string` or `{ path, name? }` | yes      | The app [module](#modules): its directory relative to the build root (`mobile/android`), or a Gradle project path (`:android`)                                                                                                                                                                                                                                                                                                                               |
| `prodRollout` | number, `0 < n <= 1`          |          | Staged rollout fraction for `prod`. Default `0.1`; `1` releases to every user at once                                                                                                                                                                                                                                                                                                                                                                        |
| `gates`       | `{ task, tracks }[]`          |          | Tasks run before a release to the listed tracks. `task` is a Gradle task, or `./kotlin` arguments with a toolchain (`test -m shared`); `tracks` are `internal`, `alpha`, `beta`, `prod`                                                                                                                                                                                                                                                                      |
| `metadata`    | `string`                      |          | Store listing dir (supply layout: `<locale>/title.txt`, `<locale>/images/`)                                                                                                                                                                                                                                                                                                                                                                                  |
| `artifact`    | `string`                      |          | `kit build --release` / `--apk` on `gradle`: file-name template for a copy of the artifact, made beside Gradle's fixed-name file (`{name}` is the config name, `{version}` is `versions.keys.android`, `{ext}` is `aab` or `apk` and is appended when absent: `{name}-{version}` gives `whalesay-1.4.2.aab`). A copy, not a rename, so Gradle's up-to-date check holds; kit's own copies are never taken for the newest artifact. Not made under `--dry-run` |
| `sentry`      | `{ org, project }`            |          | Kotlin toolchain builds: put a ProGuard UUID in the bundle's `assets/sentry-debug-meta.properties` and upload the R8 mapping under it after the store upload, also when that upload fails after the build. Requires `SENTRY_AUTH_TOKEN`. A Gradle build uses Sentry's Gradle plugin instead                                                                                                                                                                  |

### `release.services`

A map of name → service, released with `kit release <name>`: build, deploy, tag `<name>/v<version>`.

| Field        | Type     | Required | Meaning                                                                            |
| ------------ | -------- | -------- | ---------------------------------------------------------------------------------- |
| `versionKey` | `string` | yes      | A name in `versions.keys`                                                          |
| `build`      | `string` |          | Command run first                                                                  |
| `deploy`     | `string` | yes      | Deploy command. `kit release rollback` needs it to be `kit deploy <worker target>` |

A service cannot be named `ios`, `android`, `build-values`, `certs`, `status`, `promote`, `rollout`, `metadata` or
`rollback`.

## `iap`

In-app products as code: the product file is the source of truth for App Store Connect, Google Play
and RevenueCat ([In-app products](iap.md)).

```ts
iap: {
  products: 'contract/products.json',
  apple: { familySharing: true },
  play: {},
  revenuecat: { projectId: 'projd2d1fc4a' },
},
```

| Field                  | Type    | Meaning                                                                                    |
| ---------------------- | ------- | ------------------------------------------------------------------------------------------ |
| `products`             | string  | The product file (JSON), repo-relative. Required                                           |
| `apple`                | object  | App Store Connect takes part                                                               |
| `apple.bundleId`       | string  | The app. Default `release.ios.bundleIds[0]`                                                |
| `apple.familySharing`  | boolean | Family Sharing for non-consumables that do not set `apple.familySharable`. Default `false` |
| `play`                 | object  | Google Play takes part                                                                     |
| `play.packageName`     | string  | The app. Default `release.android.packageName`                                             |
| `revenuecat`           | object  | RevenueCat takes part                                                                      |
| `revenuecat.projectId` | string  | The project id (`proj…`). Required in the block                                            |
| `revenuecat.apiKeyEnv` | string  | The env var holding the project's v2 secret key. Default `REVENUECAT_API_KEY`              |

The base currency is USD (territory USA, region US).

## Validation rules

Beyond types, loading fails (exit 3) when:

| Rule                                                                                   | Reported at                        |
| -------------------------------------------------------------------------------------- | ---------------------------------- |
| Both `gradle` and `toolchain` are set                                                  | `toolchain`                        |
| A D1 database names a target that does not exist                                       | `cloudflare.d1.<key>.target`       |
| More than one D1 database has `default: true`                                          | `cloudflare.d1`                    |
| A suite extends a suite that is neither configured nor built-in                        | `maestro.suites.<name>.extends`    |
| `shots` has no `raw` and there is no `maestro` block                                   | `shots.raw`                        |
| A target is named `workspace`                                                          | `targets.workspace`                |
| A service is named after a `kit release` command                                       | `release.services.<name>`          |
| `targets.<name>.dev.ready` without `watch`                                             | `targets.<name>.dev.ready`         |
| `targets.<name>.dev.watch` with `run: false`                                           | `targets.<name>.dev.watch`         |
| `dev.ready` sets both or neither of `file` and `line`, or a `line` that is not a regex | `targets.<name>.dev.ready`         |
| `release.buildValues.<name>.match` is not a valid regex                                | `release.buildValues.<name>.match` |
| `iap.apple` has no `bundleId` and there is no `release.ios`                            | `iap.apple.bundleId`               |
| `iap.play` has no `packageName` and there is no `release.android`                      | `iap.play.packageName`             |

Other checks happen when a command needs the value: a missing `app` field with no `release` fallback,
`--release` builds without `release.android.module`, `release.ios.xcconfig` without `versions.keys.ios`.
`kit doctor` reports most of these ahead of time.

## Environment variables

Per-machine settings that sit beside the config. Set them in the shell or the repo's `.env`.

| Variable                | Meaning                                                                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `KIT_ROOT`              | The repo root, instead of walking up from the working directory                                                                          |
| `KIT_EMULATOR_ARGS`     | Extra emulator arguments for this machine, after `devices.android.emulatorArgs`. Split on whitespace; quotes keep an argument together   |
| `KIT_DEVICE_TIMEOUT_MS` | How long an emulator boot may take. Default four minutes                                                                                 |
| `KIT_CHROME`            | The Chrome binary `kit shots export` and `kit shots pages` use                                                                           |
| `KIT_OUTPUT_DIR`        | Where `kit release ios` writes `release.ios.output`. Default the repo root                                                               |
| `KIT_NO_UPDATE_CHECK`   | Any value turns off the notice that the global kit is behind, and its daily npm lookup                                                   |
| `KIT_CACHE_DIR`         | Where kit keeps what it remembers between runs (`update.json`). Default `$XDG_CACHE_HOME/kit`, else `~/.cache/kit`                       |
| `KIT_IAP_RECORD`        | A directory: `kit iap` writes each store request and response there, secrets masked (see [In-app products](iap.md#recording-a-real-run)) |

## Examples

### Minimal: one worker

```ts
import { defineConfig } from '@jordond/kit'

export default defineConfig({
  name: 'edge',
  targets: {
    api: { kind: 'worker', dir: '.' },
  },
})
```

### Gradle app with releases

```ts
import { defineConfig } from '@jordond/kit'

export default defineConfig({
  name: 'brewd',
  gradle: { root: 'apps/client', init: ':shared:dependencies' },
  versions: {
    file: 'apps/client/gradle/libs.versions.toml',
    keys: { ios: 'app-ios-version', android: 'app-android-version' },
  },
  targets: {
    client: { kind: 'gradle', dir: 'apps/client' },
  },
  release: {
    ios: {
      bundleIds: ['app.brewd'],
      project: 'apps/client/ios/iosApp.xcodeproj',
      scheme: 'iosApp',
      output: 'App.ipa',
      xcconfig: 'apps/client/ios/Configuration/Config.xcconfig',
    },
    android: {
      packageName: 'app.brewd',
      module: ':android',
      gates: [{ task: ':android:verifyBaselineProfile', tracks: ['beta', 'prod'] }],
    },
  },
})
```

`kit app`, `kit qa` and `kit shots` take the app from `release.*`; no `app` block is needed.

### Kotlin toolchain app

Lives in `.kit/kit.config.ts`; paths are still relative to the repo root.

```ts
import { defineConfig } from '@jordond/kit'

export default defineConfig({
  name: 'bekindrewind',
  toolchain: { root: '.' },
  versions: { file: 'libs.versions.toml', keys: { ios: 'app-ios-version', android: 'app-android-version' } },
  targets: {
    app: { kind: 'kotlin', dir: '.', dev: './kotlin run -m desktopApp' },
  },
  release: {
    android: { packageName: 'app.bekindrewind', module: 'androidApp' },
    ios: {
      bundleIds: ['app.bekindrewind'],
      project: 'iosApp/module.xcodeproj',
      scheme: 'app',
      output: 'App.ipa',
    },
  },
})
```

### Workers monorepo with env and D1

```ts
import { defineConfig } from '@jordond/kit'

export default defineConfig({
  name: 'infra',
  workspace: {
    lint: 'biome check',
    format: 'biome check --write',
    typecheck: 'tsc -b',
  },
  targets: {
    edge: {
      kind: 'worker',
      dir: 'apps/edge',
      envs: ['staging', 'production'],
      paths: ['packages/shared'],
      deploy: { before: ['env sync'] },
    },
    admin: { kind: 'vite', dir: 'apps/admin', paths: ['packages/shared'] },
    site: { kind: 'astro', dir: 'apps/site' },
  },
  env: {
    schema: '.kit/env.ts',
    outputs: {
      'apps/edge/.dev.vars': { pick: ['API_SECRET', 'PUBLIC_URL'], vars: { ENVIRONMENT: 'dev' } },
      'apps/admin/.dev.vars': { rename: { VITE_API_URL: 'PUBLIC_URL' } },
    },
    workerSecrets: { edge: ['API_SECRET'] },
    githubSecrets: ['CLOUDFLARE_API_TOKEN'],
  },
  cloudflare: {
    accountId: 'from-wrangler',
    d1: {
      main: { name: 'infra-db', target: 'edge', seed: 'apps/edge/seed.sql' },
    },
  },
  versions: { file: 'versions.toml', keys: { edge: 'edge-version' } },
  release: {
    services: {
      edge: { versionKey: 'edge', build: 'kit build edge', deploy: 'kit deploy edge' },
    },
  },
})
```

### Mobile app with QA, fixtures and store screenshots

```ts
import { defineConfig } from '@jordond/kit'

export default defineConfig({
  name: 'brewd',
  gradle: { root: 'apps/client' },
  versions: {
    file: 'apps/client/gradle/libs.versions.toml',
    keys: { ios: 'app-ios-version', android: 'app-android-version' },
  },
  targets: {
    client: { kind: 'gradle', dir: 'apps/client' },
  },
  devices: { android: { emulatorArgs: ['-feature', '-HardwareDecoder'] } },
  maestro: {
    dir: 'apps/client/maestro',
    version: '2.12.1',
    devices: { ios: 'iPhone 17 Pro Max' },
    suites: {
      qa: { fixture: 'portland' },
      shots: { tags: ['appstore'], fixture: 'portland', screenshots: 'brand/screenshots' },
      'shots-full': { extends: 'shots', stages: [['appstore', 'appstore-full'], ['appstore-onboarding']] },
    },
  },
  fixtures: {
    dir: 'apps/client/fixtures',
    files: [
      { from: 'app_database.db', ios: 'Documents/databases/', android: 'databases/', sqlite: true },
      { from: 'entry_photos/', ios: 'Documents/entry_photos/', android: 'files/entry_photos/' },
    ],
    clear: { ios: ['Library/Caches'], android: ['cache', 'code_cache'] },
    prepare: 'apps/client/fixtures/rebase.sh',
  },
  shots: {
    project: 'brand/studio.json',
    fonts: [{ family: 'Nunito', file: 'brand/fonts/nunito.woff2', weight: '400 800' }],
    brand: { mark: 'brand/logo.svg', wordmark: 'brewd', color: '#2c1e14', font: 'Nunito' },
  },
  release: {
    ios: {
      bundleIds: ['app.brewd'],
      project: 'apps/client/ios/iosApp.xcodeproj',
      scheme: 'iosApp',
      output: 'App.ipa',
      metadata: 'apps/client/fastlane/metadata',
    },
    android: {
      packageName: 'app.brewd',
      module: ':android',
      metadata: 'apps/client/fastlane/metadata/android',
    },
  },
})
```

### Debug app only, no releases

```ts
import { defineConfig } from '@jordond/kit'

export default defineConfig({
  name: 'prototype',
  gradle: { root: '.' },
  targets: {
    app: { kind: 'gradle', dir: '.' },
  },
  app: {
    ios: { bundleId: 'app.example', project: 'ios/iosApp.xcodeproj', scheme: 'iosApp' },
    android: { packageName: 'app.example', module: ':android' },
  },
})
```
