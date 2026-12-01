# Dependencies

`kit deps` lists and updates npm packages with bun. In a Kotlin toolchain app it also lists the
[Kotlin versions](#kotlin-toolchain-versions).

```sh
kit deps                     # everything with a newer version (`bun outdated`)
kit deps update              # newest versions the declared ranges allow; only bun.lock changes
kit deps latest wrangler     # rewrite the range to the latest release, then install
```

`update` never edits a package.json. `latest` rewrites the range where it is declared, the workspace
catalog entry first, and keeps how the range was spelled (`^`, `~` or exact). Both put back `catalog:`
references that bun unpins in the root manifest. Every form takes `--dry-run` and `--json`.

## Without a root package.json

A repo that keeps package.json out of the root (a Kotlin toolchain app: see
[Kotlin toolchain](kotlin-toolchain.md)) installs its packages per directory. `kit deps` then runs in each
target directory that has a package.json, in config order, and in kit's install dir (`.kit/`) last. A
target below a directory with a lockfile and a package.json runs there, once. Targets with no
package.json are left out.

```sh
kit deps                       # one table per directory
kit deps update                # each directory that has something in range
kit deps latest wrangler       # every directory that declares wrangler; installs in those only
kit deps latest wrangler api   # the api target's directory only
kit deps site kit              # list two directories; `kit` is the install dir
```

A word that is a target name (or one of the directories) narrows the run; any other word after `latest` is
a package. `latest` fails when none of the directories it covers declares a package.

`--json` reports per directory: `kit deps` prints `{ ok, dirs: [{ dir, ok, outdated }] }`, `update` prints
`{ dryRun, ok, dirs: [{ dir, ok, packages, cmds? }] }`, and `latest` adds `dirs` (the directories it
changed) to `{ dryRun, ok, edits, restored }`, with each edit's `path` relative to the repo root.

A repo with a root package.json is one bun workspace: `kit deps` runs once at the root, takes no target
names, and its `--json` has no `dirs`.

## After a change

Some files are generated from an installed package and go stale when it moves: a wrangler bump makes
`wrangler types --check` fail until `worker-configuration.d.ts` is regenerated. `update` and `latest`
finish by running what each target is owed for the packages they moved.

`afterDeps` on a target is a command (or a list) run in the target's `dir` after `kit deps` changed any
package in the directory the target installs from:

```ts
targets: {
  api: { kind: 'worker', dir: 'api', afterDeps: 'bun run types' },
  site: { kind: 'astro', dir: 'site', afterDeps: ['bun run sync', 'bun run build:icons'] },
},
```

A target with no `afterDeps` gets one default, in a repo with no root package.json: when wrangler moved
and the target is a Worker (kind `worker`, or any kind with a wrangler config in its `dir`), kit runs the
target's own script that calls `wrangler types`, whatever it is named. A script that passes `--check` is
not that script. When the target has no such script, kit runs nothing and prints the command to type
(`cd admin && bun x wrangler types`), because only the repo's script knows the flags the committed file
was written with. `afterDeps: false` turns the default off.

A repo with a root package.json runs `afterDeps` commands only, for every target that sets one, after
any change.

"Moved" means the packages kit itself changed: the in-range ones `update` named, and the ones `latest`
rewrote a range for. A command that fails makes `kit deps` exit with its code. `--dry-run` lists the
commands without running them, and `--json` reports them as
`after: [{ target, dir, cmd, ran, ok? }]`, where `ran: false` is a command kit only printed.

## Duplicates

After `update` or `latest`, kit reads the directory's `bun.lock` for the packages it just moved. One that
is still resolved a second time under a dependent, on another version, gets a warning:

```
▲ vite 8.0.1 is installed twice in site/bun.lock: astro keeps 7.3.0
  › bun why vite  (in site)
```

That is how part of the tree stays on the old version after a bump. Often the dependent's own range
requires it; `bun why` shows which. The run is not failed, and `--json` lists them under `duplicates`.

## Kotlin toolchain versions

With `toolchain` in the config, `kit deps` also lists the versions the Kotlin side declares, each with
the latest stable and the latest prerelease from Maven metadata:

```
› Kotlin
| Dependency                             | Current            | Stable             | Prerelease    | Declared in                                    |
|----------------------------------------|--------------------|--------------------|---------------|------------------------------------------------|
| org.jetbrains.kotlinx:kotlinx-datetime | 0.8.0-0.6.x-compat | 0.9.0-0.6.x-compat |               | libs.versions.toml: versions.kotlinx-datetime  |
| androidx.room3:room3-runtime           | 3.0.3              |                    | 3.1.0-alpha04 | libs.versions.toml: versions.room              |
| org.jetbrains.kotlin:kotlin-cli        | 0.14.1             |                    | 0.15.0-dev-12 | kotlin: kotlin_cli_version                     |
23 up to date (--verbose lists them)
```

**This is a listing.** `kit deps update` and `kit deps latest` change npm packages only; they do not
rewrite `libs.versions.toml`, a `module.yaml` or the wrapper. Edit those by hand, then run
`./kotlin --version` for a wrapper change. Rewriting is planned.

What is read, under `toolchain.root`:

| File                                                       | Versions                                                                                                                                                                                                                                          |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `libs.versions.toml`                                       | `[libraries]` and `[plugins]`, with `version.ref` or an inline `version`. Libraries that share a `version.ref` are one row, looked up as the first of them. A `[versions]` key nothing references (an app version) is not a dependency            |
| each `module.yaml` in `project.yaml`, and what it `apply`s | `settings.kotlin.version`, `settings.compose.version`, `settings.ktor.version`, `settings.kotlin.serialization.version` (also under `settings@<platform>` and `test-settings`), and every raw `group:artifact:version`, compiler plugins included |
| `kotlin`                                                   | `kotlin_cli_version`, looked up in the wrapper's own download repository                                                                                                                                                                          |

The settings keys name no artifact, so each is looked up as one that ships with that version:
`kotlin-stdlib`, Compose Multiplatform's `runtime`, `ktor-client-core` and `kotlinx-serialization-core`.

Lookups go to Maven Central and Google Maven (Google first for `androidx.`, `com.android.` and
`com.google.android.` groups). `KIT_MAVEN_REPOS`, a comma-separated list of repository URLs, replaces
both: a mirror, or a repository that holds private artifacts. An artifact no repository has is a warning
with the reason, and the run still exits 0.

How a version is judged:

- A version with `alpha`, `beta`, `rc`, `cr`, `m<n>`, `dev`, `eap`, `preview`, `pre` or `canary` in it is a
  prerelease. It is only ever shown under `Prerelease`, also when the current version is itself a
  prerelease. `-SNAPSHOT` versions are ignored.
- Any other suffix is part of the version's line: `0.8.0-0.6.x-compat`, `33.4.0-jre`. Only versions on
  the current version's line are compared, so `0.8.0-0.6.x-compat` is offered `0.9.0-0.6.x-compat` and
  never plain `0.9.0`.
- `Stable` is blank when the current version is the newest stable on its line. `Prerelease` is filled only
  when it is newer than that.

In a repo with no root package.json, the name of a `kotlin` target picks this side alone
(`kit deps app`), and naming npm targets leaves it out. `--json` adds
`kotlin: [{ name, current, stable?, prerelease?, outdated, file, where, error? }]` to the document;
`--dry-run` reads the files, looks nothing up, and lists what it found.
