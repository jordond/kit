# Dependencies

`kit deps` lists and updates npm packages with bun. In a Kotlin toolchain app it also lists the
[Kotlin versions](#kotlin-toolchain-versions).

```sh
kit deps                     # everything with a newer version (`bun outdated`)
kit deps update              # newest versions the declared ranges allow; only bun.lock changes
kit deps latest wrangler     # rewrite the range to the latest release, then install
kit deps wrapper             # Kotlin toolchain: write the wrapper's checksum
```

`update` never edits a package.json. `latest` rewrites the range where it is declared, the workspace
catalog entry first, and keeps how the range was spelled (`^`, `~` or exact). It leaves a package declared
by a reference (`npm:`, `file:`, `catalog:<name>`, a git URL) as it is. Both put back `catalog:`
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
a package. `latest` fails when none of the directories it covers declares a package. `update`, `latest`
and `wrapper` are commands: a target of that name cannot be narrowed to by name.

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
rewrite `libs.versions.toml`, a `module.yaml` or the wrapper. Renovate moves those versions (see
[Renovate](#renovate)), or edit them by hand; then `kit deps wrapper` writes the wrapper's checksum.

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

### `kit deps wrapper`

`kotlin_cli_version` in the wrapper moves, and `kotlin_cli_sha256` goes stale: the wrapper refuses a
download that does not match it. `kit deps wrapper` downloads the dist the wrapper pins (the URL the
script builds from `KOTLIN_CLI_DOWNLOAD_ROOT`, which in your environment beats the script's default),
hashes it, and writes the SHA-256 into `kotlin` and, when it exists, `kotlin.bat` (which also gets
`set kotlin_cli_version=` from `kotlin`; CRLF is kept). A file is written only when its content
changes, and the run exits 0 whether or not anything did.

- Needs `toolchain` in the config; it works in a repo with no `package.json`. Takes no arguments.
- `--dry-run` prints the URL and the files and downloads nothing; with `--json` that is
  `{ version, url, changed: [], dryRun: true }` (no `sha256`).
- `--json` otherwise prints `{ version, url, sha256, verified, changed, dryRun }`.
- A download that is not HTTP 200 exits 1 and names the URL. The download root must be https
  (`http` only for localhost), a redirect may not drop to `http`, and a `kotlin_cli_version` outside
  `A-Za-z0-9._+-` (what the wrapper script itself parses) is refused with exit 3.
- The download is hashed as it streams (it is hundreds of MB) with progress on stderr (quiet under
  `--quiet`). It aborts after 60 seconds with no data, or 30 minutes in all.
- Both wrapper files are checked before either is written: a `kotlin.bat` without its
  `set kotlin_cli_sha256=` line fails with exit 3 and leaves `kotlin` as it was.

**What the checksum means.** It pins what the registry served at that moment: trust on first use. kit
checks it against the registry's `<dist>.sha256` file, and fails with nothing written when the two
differ. When the registry has no such file (404) kit says so and goes on with an unverified checksum
(`verified: false`); any other failure to read it is an error. On a mismatch, retry once; if it
persists, do not pin the checksum: the download root is serving something other than the registry's
release (check `KOTLIN_CLI_DOWNLOAD_ROOT` and the network path), so look at the Kotlin Toolchain release
before you go on.

## Renovate

`github>jordond/kit//renovate/kotlin-toolchain` is a preset for a Kotlin toolchain app. It reads the
wrapper's `kotlin_cli_version` (in `kotlin` and `kotlin.bat`) and the Maven coordinates written inline in
a `module.yaml` (`- group:artifact:1.0`, `dependency: group:artifact:1.0`), and groups the toolchain
into one PR (`kotlin toolchain`). the toolchain template extends it:

```json
{
  "extends": [
    "config:recommended",
    "github>jordond/kit//renovate/default",
    "github>jordond/kit//renovate/kotlin-toolchain"
  ]
}
```

Hosted Renovate reads a preset from kit's default branch, so it exists from the kit release that ships
it; an earlier pin of the extends line cannot resolve it. A repo that sets `enabledManagers` must list
`custom.regex`, or the preset's managers never run. Version catalogs (`libs.versions.toml`) are read by
Renovate's own managers, not this preset.

A Renovate PR moves the version and leaves the checksum. This workflow writes it onto the PR branch
and re-runs the checks, which a push by `GITHUB_TOKEN` would not start:

```yaml
name: kotlin-wrapper
on:
  pull_request:
    paths:
      - kotlin
      - kotlin.bat
permissions:
  contents: write
  actions: write
jobs:
  checksum:
    if: github.actor == 'renovate[bot]'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7
        with:
          ref: ${{ github.event.pull_request.head.ref }}
      - uses: jordond/kit/.github/actions/setup@<sha> # vX.Y.Z
      - run: kit deps wrapper
      - name: Commit the checksum
        env:
          BRANCH: ${{ github.event.pull_request.head.ref }}
          GH_TOKEN: ${{ github.token }}
        run: |
          git diff --quiet && exit 0
          git config user.name 'github-actions[bot]'
          git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
          git commit -am 'chore(deps): update kotlin wrapper checksum'
          git push
          gh workflow run ci.yml --ref "$BRANCH"
```

Both actions are pinned by commit SHA with a version comment, as `kit doctor --ci` expects of the setup action. Pin the setup action the way the rest of your workflows do (`kit doctor --ci` checks it). The
workflow-dispatched run needs `workflow_dispatch` on the workflow it starts.
