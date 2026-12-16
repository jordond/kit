# Affected targets, missing installs, preview, step timings and clean

## Affected targets

```sh
kit check --affected                        # what this branch changed since origin/<default branch>
kit test --affected --base origin/develop
kit lint api web --affected                 # named targets ∩ affected ones
```

`lint`, `format`, `typecheck`, `check`, `test` and `build` take `--affected [--base <ref>]`: only the
targets changed since the merge base with `<ref>` run, counting commits on the branch plus staged,
unstaged and untracked files. The default base is `origin/<default branch>` (from `origin/HEAD`), then
`origin/main`, then `main`; a base that doesn't exist runs everything, with a warning.

A target is affected by a change under its `dir`, or under one of its `paths` (dirs or globs, for shared
code that lives elsewhere):

```ts
targets: {
  api: { kind: 'worker', dir: 'apps/api', paths: ['packages/shared', 'schema/**/*.sql'] },
}
```

A glob that matches a directory (`packages/*`) claims everything under it, and a `!` entry excludes:
`paths: ['packages/shared', '!**/*.md']`. Exclusions apply after the other entries and never to `dir`;
a file a target claims and then excludes is ignored (it does not count as unclaimed).

The workspace packages a target depends on (by package name, whatever the version spec, or `link:` and
relative specs; transitively) also select it: a change under `packages/shared` selects its dependents, for
`--staged` too and for targets with `unclaimed: false`. This default never narrows: the dir stays
unclaimed, so such a change still selects every target as before. `affected: { dependencies: 'claim' }`
narrows it to the dependents (relative imports and tsconfig `extends` into a package are not seen: list
those in `paths`), and `false` turns it off; see [CONFIG](CONFIG.md#affected).

When HEAD is the default base itself with a clean tree (a push build of `main`), there is nothing to
compare: every target runs, with a warning, and `--json` adds `reason: "head-is-base"`. Pass
`--base HEAD~1` or the previous release tag there. With an explicit `--base`, no difference means
nothing runs. When `kit.config.ts` sits below the git root, a change outside it counts as unclaimed.

A target at the repo root (`dir: '.'`) with a positive `paths` entry is affected by those paths only (and
by files no target claims), not by every change; without `paths` it is affected by every change. The
top-level `affected.ignore` (dirs or globs, `!` to keep) drops matching changed files before selection, for
`--affected` and `kit affected` but not `--staged`; see [CONFIG](CONFIG.md#affected).

A target with `affected: { unclaimed: false }` is selected only by files it claims, never by one no target
claims; set it on an expensive target that should run for its own `paths` alone (a root target needs `paths`
for this, else config error):

```ts
app: { kind: 'kotlin', dir: '.', paths: ['mobile/**', 'libs.versions.toml'], affected: { unclaimed: false } },
site: { kind: 'vite', dir: 'site' },
```

A target with `unclaimed: false` can still follow the kit pin: list `@jordond/kit` in its `paths`, and a
change to the pin lines in `package.json` or a lockfile (root or `.kit/`) selects it; see
[CONFIG](CONFIG.md#affected).

A changed file that no target claims (the root lockfile, `kit.config.ts`, `.kit/package.json`, CI
workflows) affects every target, and the workspace commands run whenever anything changed. Nothing changed exits 0. Unlike
`--staged`, tools get no file list: `--affected` only picks targets, and the two can't be combined.
`--staged` picks targets by the same `dir` and `paths` rule, but a staged file no target claims selects
none (the workspace commands still get it), so pre-commit hooks stay fast.
`--json` adds `affected` (the target names) and `base`.

### `kit affected`

`kit affected [targets...] [--base <ref>] [--staged] [--json] [--github-output]` prints the targets a change
affects and runs nothing, by the rules above: one name per line on stdout, in config order (notes go to
stderr), exit 0 whether or not anything is affected. Named targets intersect with the affected ones.
A change no target claims (lockfile, CI, `kit.config.ts`) reports every target. A base that doesn't
exist, or HEAD being the default base with a clean tree, also reports every target with a warning, as
`--affected` runs everything; in a shallow clone the warning says to fetch the base. `--staged` uses the
staged files and, as for the verbs, a file no target claims selects none.

**The base in GitHub Actions.** With no `--base`, when `GITHUB_ACTIONS=true` and the event payload
(`GITHUB_EVENT_PATH`) is readable, the base comes from it: `pull_request` and `pull_request_target` use
`pull_request.base.sha`, `push` uses `before`, `merge_group` uses `merge_group.base_sha`; any other event
has no base of its own (a `workflow_dispatch` or `schedule` run) and uses the default above; when that
default is not in the clone, the payload's `repository.default_branch` is the base for the compare API
below. This makes push builds of `main` compare against the previous tip, not
against themselves. A `before` of all zeros is a new branch: every target, `reason: "new-branch"`.

**No history.** When that base commit is not in the clone (a shallow or sparse checkout) and
`GITHUB_REPOSITORY` plus `GITHUB_TOKEN` or `GH_TOKEN` are set, kit asks the GitHub compare API
(`GITHUB_API_URL` is honoured, for GHES) and uses the changed files, a rename counting under both its
paths. 300 files or more is more than the API lists: every target, `reason: "too-many-files"`. A compare
that lists no files (a run of the default branch's own tip) selects no target; in git mode that case is
`head-is-base`, every target. A failed
request reports every target, as a missing base does. Without a token the warning says to use
`fetch-depth: 0` or set `GH_TOKEN`.

`--json` prints `{ base, baseSha, source, affected, all, reasons }`: `source` is `git` or `github-api`,
`reason` is `base-not-found`, `head-is-base`, `new-branch` or `too-many-files`: `all` is the named targets (or every target),
`reasons` maps each affected target to the changed files behind it (absent with `reason: "base-not-found"`
or any `reason`, where nothing picked the targets). `--github-output` also appends `affected=<json array>`
and `<target>=true|false` for each of `all` to the file `$GITHUB_OUTPUT` names, and fails when it is unset.

A `changes` job replaces a path-filter action (`dorny/paths-filter`): no `fetch-depth` is needed, because
the base comes from the event and the files from the compare API.

```yaml
jobs:
  changes:
    runs-on: ubuntu-latest
    outputs:
      affected: ${{ steps.kit.outputs.affected }}
      client: ${{ steps.kit.outputs.client }}
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
      - id: kit
        run: bunx kit affected --github-output
        env:
          GH_TOKEN: ${{ github.token }}
  client:
    needs: changes
    if: needs.changes.outputs.client == 'true'
    runs-on: ubuntu-latest
    steps:
      - run: echo "client changed"
```

## Missing installs

In a fresh clone a JS target (`worker`, `vite`, `astro`, `package`, `custom`) has no `node_modules`, and its
tools fail with errors like `astro: command not found`. The verbs (`lint`, `format`, `typecheck`,
`check`, `test`, `build`) and `kit dev` install first in that case: an `install` group runs
`<pm> install` once per install root, ahead of the workspace and the targets. `--dry-run` lists it.

- The package manager is the one of the nearest lockfile, and the install runs in that lockfile's
  directory (the repo root for a workspace), as `kit doctor --fix` does for a missing wrangler.
- It only runs when `node_modules` is missing and the `package.json` has dependencies. An install
  that is out of date is not detected: run the package manager yourself after pulling.
- The repo root is installed the same way when the run has `workspace` commands.
- A target's local path dependencies (`link:`, `file:` or a relative path in `dependencies`,
  `devDependencies` or `optionalDependencies`) that point at a directory with its own `package.json`
  are installed first, when their own `node_modules` is missing. Members of the target's workspace share
  its install and need none.
- With `CI` set to `true` or `1` the install is frozen: `bun install --frozen-lockfile`, `npm ci`,
  `pnpm install --frozen-lockfile`, `yarn install --immutable`. Without a lockfile it stays a plain
  install. So a CI job needs no `bun install --frozen-lockfile` step ahead of kit.
- `kit deploy` installs a missing `node_modules` the same way, ahead of its `before` steps. (It used to
  skip this with no stated reason, so deploy jobs prefixed `bun install` to `deploy.run`.)

## `workspace` and package scripts

`worker`, `vite`, `astro` and `package` targets run their own `lint`, `format`, `typecheck` and `test`
package script by default. When `workspace.<verb>` is set (and not `false`) that default is off for the
verb: the workspace command covers every target, so it does not run twice. A target's own value still
runs. `gradle` and `kotlin` targets are unaffected.

A workspace `lint` or `format` written `{ run, files }` ([CONFIG](CONFIG.md#workspace)) is a tool for some
files, so it does not turn the scripts off: the targets' own scripts run as well, and a target the tool
already covers needs `lint: false`. Under `--staged` it gets the staged files matching `files`, and is
skipped when none match.

## Preview

For an app target (`gradle` or `kotlin`), `kit preview` renders its Compose previews: see
[Compose previews](compose-previews.md). The rest of this section is about web targets.

`kit preview <target>` serves one target's production build locally. It runs the target's `preview`
package script (`bun run preview`, or the detected package manager's equivalent) in the target's dir, after
the same missing-install step as `kit dev`. Arguments after `--` reach the script
(`kit preview web -- --port 4173`). The target must be one `worker`, `vite`, `astro`, `package` or `custom`
target with a `package.json`; with no `preview` script it fails and says where to add one. Build first
(`kit build web`).

This is not `kit deploy <worker> --preview`, which uploads a Cloudflare preview version.

A repo command at `.kit/commands/preview.ts` now collides with this built-in: kit refuses it, naming the
file, until it is renamed or sets `override: true` (a repo command that only ran `bun run preview` can be
deleted).

## `before` and `mute`

A target's verb can be `{ run?, before?, mute? }` ([Config](CONFIG.md#targets)). The `before` kit commands
of the selected targets run once, in a `before` group after the installs and ahead of the workspace and
the targets; a target `--affected` or `--staged` skips does not trigger them. `kit dev` runs them before
the servers start, `kit deploy` before each target's deploy (a step several targets share runs once).
`mute` drops matching output lines from the steps.

## Dev: `watch` and `ready`

A server that serves what a compiler writes needs both running. `dev` takes `watch` (shell commands, run
in the target's `dir`) and `ready` (when `run` may start):

```ts
api: {
  kind: 'worker',
  dir: 'apps/api',
  dev: { watch: 'bun run build:watch', ready: { file: 'dist/index.js', timeout: 60 } },
},
```

- The kind's default `run` (`wrangler dev`) is kept: compile-then-serve is two keys. Set `run` to change
  the server. A Gradle task name in `watch` is not resolved; write `./gradlew …`.
- The watchers start first, with the same environment as the server (`KIT_ENV`, the dev registry).
  Without `ready`, `run` starts at once. With it, `run` waits until `ready.file` exists (checked every
  250 ms) or a watcher prints a line matching `ready.line` (ANSI colours stripped, split on `\r` as well
  as newlines, matched before `mute` drops the line). A watcher that writes the file and exits 0 is ready.
  The ready file may be stale from an earlier build. To make `run` wait for a fresh one, delete it at the
  start of the watcher command: `watch: 'rm -f dist/ready && bun run build:watch'`. (`before` takes kit
  commands only.)
- No signal within `timeout` seconds (default 120), or every watcher exiting before it, fails the lane
  with `watch not ready after <n>s (<file or line>)`, stops the other lanes and exits 1.
- A watcher that exits non-zero, at any time, kills the lane's server and fails the lane. One that exits 0
  is fine. When the server ends, kit stops the lane's watchers (SIGTERM to their process group, SIGKILL
  after 5 seconds) and waits for them. Ctrl-C stops all.
- A lane with `watch` is not attached to the terminal, even `kit dev api` alone: its output is prefixed
  and filtered like several lanes, and stdin is not forwarded.
- `kit dev --dry-run` prints the watchers and the ready signal; `--json` adds `watch` and `ready` to the
  target's plan entry.

## Step timings

After a verb runs more than one step, the summary lists the five slowest (`--verbose`: all of them).
With `--json`, every step has `ms` and the document a total `ms`; `deploy`, `release` and `init` report
the same fields.

## Clean

```sh
kit clean --dry-run       # list what would go, with sizes
kit clean client          # one target
kit clean --deep --yes
```

`kit clean [targets...]` deletes build output: `.gradle/`, `.kotlin/` and each Gradle project's `build/`
under the Gradle root (never `~/.gradle`), the Kotlin toolchain's `build/`, `dist/`, `.wrangler/tmp`,
`.astro` and the bundler caches in `node_modules` for worker, vite and astro targets, and the
`release.ios.output` .ipa with its dSYM zip (their dir too, only when it holds nothing else and git
tracks nothing in it). `--deep` adds `node_modules` (root and `.kit/`), `.wrangler/state` (your local
D1/KV data) and the configured iOS project's Xcode DerivedData. It lists every path with its size and asks
first (`--yes` skips the question); `--json` reports `{ removed: [{ path, bytes }], bytes }`. Symlinks
and anything that resolves outside the repo root are refused.
