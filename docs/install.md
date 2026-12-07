# Installing and updating kit

## Install

```sh
bun add -d @jordond/kit
kit --help
```

Install it globally too (`bun add -g @jordond/kit`) to get `kit` on your `PATH`: the global launcher finds
the nearest `kit.config.ts` and runs that repo's own pinned copy.

Keep the global kit at least as new as the repos it is used in. A launcher only knows the repo layouts
of its own release, so an older global kit can miss a newer repo's copy. kit guards against running
the wrong copy:

- A kit that finds the repo's own copy installed, and is not that copy, runs the repo's copy instead.
- A repo copy that is installed but behind the pin (a pulled bump without a reinstall) draws a warning
  naming the install to run; the command still runs. `--json` runs and `complete`/`completion` stay quiet.
- A kit whose version the repo's pin excludes, in a repo whose copy is not installed, stops with exit 4
  and names the install to run. `catalog:` pins are judged too, resolved through bun's catalogs
  (`catalog`/`catalogs` in package.json or under `workspaces`; for `.kit/package.json`, the repo root's
  package.json is read as well). pnpm-workspace.yaml and yarn catalogs are not read, so those pins go unjudged. `kit doctor`, `kit upgrade`, `kit init`, `--help` and `-V` still run,
  with a warning.
- `kit doctor` warns when the `kit` on `PATH` is older than the repo's, or than the latest release on npm.

Kits before this guard cannot check themselves: update a global kit older than 0.8 by hand.

### Updating the global kit

```sh
kit upgrade --global         # the latest release on npm
kit upgrade --global 0.9.0
kit upgrade --global --dry-run
```

Runs the install with the package manager that owns the `kit` on `PATH` (`bun add -g`, `npm install -g`,
`pnpm add -g` or `yarn global add`, read from where the copy lives). Outside a repo, plain `kit upgrade`
does the same. In a repo, `kit upgrade` only moves the repo's pin, then says so when the global kit is
older than the release it moved to. A `kit` on `PATH` that no package manager installed (a linked
checkout) is left alone.

kit tells you when the global kit is behind: one line after a command, at most once a day per release.

```
▲ kit 0.9.0 is out; the kit on PATH is 0.8.1
  › kit upgrade --global
```

It compares the `kit` on `PATH` with the latest release on npm and with the kit that is running (a
repo's copy can be newer). npm is asked once a day, from a background process, so no command waits on
the network; the answer is kept in `~/.cache/kit/update.json` (`XDG_CACHE_HOME` and `KIT_CACHE_DIR` move
it). There is no notice in CI, without a terminal, with `--json`, or when `KIT_NO_UPDATE_CHECK` is set.

## Install dir: the root or `.kit/`

kit is a dev dependency in the root `package.json`, or in `.kit/package.json` for repos that must not have
a root `package.json`:

```sh
mkdir -p .kit && cd .kit && bun init -y && bun add -d @jordond/kit   # then: .kit/node_modules/.bin/kit
```

The config can sit next to it as `.kit/kit.config.ts`, where editors resolve the `@jordond/kit` import
through `.kit/node_modules`; a root `kit.config.ts` wins when both exist and still runs (kit resolves the
import to itself), but editors show it unresolved. Paths in the config are relative to the repo root in
both places. The launcher, `kit init`, `kit doctor`, `kit upgrade`, the setup action and
`mobile-distribute.yml` all look in both places. Kotlin toolchain repos need `.kit/`: the toolchain runs
`pnpm add` for its Kotlin/Wasm test browser in a build folder with no `package.json`, and pnpm installs
into the nearest one above it.

### What `.kit/` holds

| File                                | Needed                                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------- |
| `package.json`, lockfile            | The kit pin. `typescript`, `vite-plus` and `@types/bun` too, when the repo has commands |
| `kit.config.ts`                     | The config (or `kit.config.ts` in the root)                                             |
| `tsconfig.json`                     | One line, `{ "extends": "@jordond/kit/tsconfig.json" }`; `kit init` writes it           |
| `commands/`, `preflights/`, `test/` | The repo's own commands, release preflights and their tests                             |

Nothing else: no `vite.config.ts`, no lint, format or typecheck scripts, and no target in `kit.config.ts`.
`kit check kit` and `kit test kit` check that code with the settings kit ships; a `tsconfig.json` or
`vite.config.ts` the repo keeps in `.kit/` is used instead. kit's `package.json` exports them:

| Import                       | Is                                                              |
| ---------------------------- | --------------------------------------------------------------- |
| `@jordond/kit/tsconfig.json` | The base tsconfig for `.kit/`                                   |
| `@jordond/kit/vite`          | The Vite+ lint and format preset                                |
| `@jordond/kit/zod`           | The zod kit parses the config with, for commands and preflights |

See [Checking the commands](commands.md#checking-the-commands).

## Keeping kit up to date

A repo pins kit twice: the `@jordond/kit` range in `package.json` (or `.kit/package.json`) and the
`jordond/kit/…@<sha> # vX.Y.Z` refs in `.github/workflows`. Both must name the same release;
`kit doctor --ci` fails when they differ.

By hand:

```sh
kit upgrade            # the latest release on npm
kit upgrade 0.6.0
```

Moves the range, runs the install, and rewrites every workflow ref to that release's tag commit.
Every `"$schema"` in the repo's JSON that names a schema kit publishes (the product file's
`iap.schema.json`) moves to the release's major.minor, so `kit iap check` stops warning about it.
Re-running it repairs workflow pins that lag the npm pin (`kit doctor --fix` does that part too).

With Renovate, extend kit's preset (the `kit init` templates write this `renovate.json`):

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": ["config:recommended", "github>jordond/kit//renovate/default"]
}
```

The preset puts the npm package and the workflow refs in one group, so a kit release arrives as one
PR; moves the `package.json` range itself (`^0.6.0` to `^0.6.1`), never only the lockfile; and keeps
the workflow refs pinned to a commit SHA with the `# vX.Y.Z` comment kit reads. A Kotlin toolchain app
also extends `github>jordond/kit//renovate/kotlin-toolchain` (the wrapper and `module.yaml` versions):
see [Dependencies](deps.md#renovate).

## Shell completion

```sh
source <(kit completion zsh)                                  # ~/.zshrc, after compinit
source <(kit completion bash)                                 # ~/.bashrc
kit completion fish > ~/.config/fish/completions/kit.fish
```

The script calls back into the `kit` on your `PATH`, so it follows each repo's pinned version and
works outside a repo too. `kit init` offers to install it for your `$SHELL` when `kit` is on `PATH`, and
never in CI: fish gets its completions file; zsh and bash get the script in `~/.config/kit/` and a line
in `~/.zshrc` (`~/.bash_profile` on macOS, else `~/.bashrc`) that sources it. Sourcing a file means no
kit process runs when a shell starts.
