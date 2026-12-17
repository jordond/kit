# Doctor

`kit doctor` checks the tools the config needs. Two checks only warn, because they are per-machine setup:
a repo with `mise.toml` warns when mise isn't installed or a pinned version differs, and a repo with
`lefthook.yml` warns when lefthook isn't installed or `lefthook install` hasn't been run in the clone.

The `bun` check warns when the bun on PATH, the `bun` pin in `mise.toml` and `packageManager` (or
`devEngines.packageManager`) in package.json disagree. mise reads the first on a developer's machine and
kit's [setup action](../.github/actions/setup/README.md) reads them in that order in CI, so two different
pins mean CI and a laptop can run different buns, and a failure in one stays hidden in the other. The
manifest is the one the action reads: the root package.json, else `.kit/package.json`. A range in
`devEngines` is not compared.

The `ios-scheme` check warns when the shared schemes folder of the configured Xcode project
(`<project>/xcshareddata/xcschemes`, from `app.ios` or `release.ios`) holds scheme files but none named
after the configured scheme, and names the file to rename or delete. `xcodebuild -scheme <scheme>` then
fails with `does not contain a scheme named`, and in a [Kotlin toolchain](kotlin-toolchain.md) app
nothing repairs it: the toolchain writes its scheme only into a folder that has none. A renamed copy
(`ios.xcscheme` next to a configured `app`) is the usual cause.

A repo with code under `.kit/` gets a `.kit code` check, warnings only: a `.kit/tsconfig.json` that sets
nothing beyond `@jordond/kit/tsconfig.json`, a `paths` entry that pins zod (import `@jordond/kit/zod`
instead), a `.kit/vite.config.ts` that is only kit's preset (delete it), and `typescript` or `vite-plus`
missing from the install dir, which makes `kit check` skip that code (`vite-plus` only when
`workspace.lint` is unset). See
[Checking the commands](commands.md#checking-the-commands).

A `leftovers` check warns about tooling a repo wrote before kit covered it, and says nothing when it
finds none. Three rules, each a statement of fact about a file: a `Gemfile` that declares no gems (only
`source` lines and comments) in a repo that releases to iOS or Android, since kit runs fastlane from its
own bundle; a `package.json` beside a `gradle` or `kotlin` target whose scripts only echo, which kit never
reads for that kind; and a workflow step that runs `bun install` straight after the
`jordond/kit/.github/actions/setup` step, which has installed already. It only warns: `--fix` never
deletes them.

When the config has `release.buildValues`, `kit doctor` warns (`build-values`) about values a release of the
configured platforms would stop on, by name. It never fails: only a release build needs them. See
[Build values](releases.md#build-values). With `release.buildConstants` it also warns (`build-constants`) when
`.kit/build-values.properties` is missing or out of date, which `--fix` repairs, and when a Kotlin toolchain
project does not load kit's plugin.

When the config has an `iap` block, `kit doctor` warns for each configured store whose credentials are
missing (`iap-credentials`): `kit iap sync` skips such a store. See [In-app products](iap.md#credentials).

When `env.githubSecrets` is set or a workflow releases with kit, `kit doctor` warns (`github-secrets`)
about GitHub Actions secrets that are missing where CI reads them, by name: `production/NAME` for an
environment's secret. It needs `gh` and a login, and is skipped without them or on GitHub Actions.
`kit env check` applies the same rule and fails on it; see [Env](env.md#github-environments-and-bundles).

When the config has a `shots` block, `kit doctor` also checks for Chrome, which `kit shots export` and `kit shots pages` use to render store artwork. It warns if Chrome or Chromium is missing or older than 112; install Google Chrome or set `KIT_CHROME` to a Chrome or Chromium binary.

```sh
kit doctor --fix             # list the fixes, confirm once, apply, check again
kit doctor --fix --yes       # no question (needed without a terminal)
kit doctor --fix --dry-run   # list them only
```

`--fix` repairs what is safe and local, runs the touched checks again, then reports (and exits on)
the state after the fixes. A fix is "fixed" only when its check passes afterwards: a command that ran
and left the check failing (tools `mise install` put somewhere this shell does not look yet) is
reported as applied, with the next step.

| Check                                     | Fix                                                                                                                           |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `AGENTS.md` kit block out of date         | `kit agents sync`; a repo without the block is not checked (see [Coding agents](agents.md))                                   |
| `.kit/tsconfig.json` repeats the defaults | rewrites it as `{ "extends": "@jordond/kit/tsconfig.json" }`; not when it pins zod, since the imports change with that        |
| lefthook hook not installed               | `lefthook install`                                                                                                            |
| mise tool missing or drifted              | `mise install`                                                                                                                |
| wrangler not installed                    | the worker's install: the package manager of the nearest lockfile above the worker dir, run where that lockfile is            |
| iOS / Android version drift               | writes the TOML version to the xcconfig's `MARKETING_VERSION` / the module.yaml's `versionName`                               |
| Kotlin toolchain wrapper not executable   | `chmod +x`                                                                                                                    |
| workflow pins behind the npm pin          | moves them to that release's tag commit, as `kit upgrade` does; skipped with a note when the tag cannot be resolved (offline) |

Xcode, the JDK, the Android SDK, logins, `.env` values, secrets, and leftover files and workflow steps are never fixed: those checks keep
their hint. Plain `kit doctor` ends with `N fixable with kit doctor --fix` when there is something to
apply, and `--json` adds `fixes: [{ id, description, applied, ok, error?, hint? }]`, where `ok` is whether
the check passes after the fix.
