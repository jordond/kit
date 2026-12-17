# Coding agents

An agent that finds a `kotlin` wrapper or `gradlew` in a repo runs it. kit gives it three reasons not to:
a guide it reads at the start of every session, a command that prints the same guide, and (opt-in) a
Claude Code hook that refuses the direct build and names the kit command. For a repo not on kit yet, it
prints a prompt that has an agent do the migration.

```sh
kit agents sync            # AGENTS.md block + CLAUDE.md import
kit agents sync --hooks    # and the Claude Code hook
kit agents guide           # the block on stdout
kit agents migrate         # a prompt for an agent to move this repo onto kit
kit agents upgrade         # a prompt for an agent to apply the changelog since the last kit upgrade
kit init --agents          # write the guide during init; --hooks adds the hook too
```

## The guide

`kit agents sync` writes one block into `AGENTS.md`, between `<!-- kit:start -->` and `<!-- kit:end -->`.
kit owns that block and nothing else: text outside the markers is kept, a file without the block gains it
at the end, and a missing file is created. `CLAUDE.md` gets an `@AGENTS.md` import (appended when the file
exists and does not mention `AGENTS.md`), so Claude Code loads the same guide.

The block is generated from `kit.config.ts`: the command table, the targets and their kinds, the
passthrough (`kit kotlin` or `kit gradle`), and for a Kotlin toolchain project the module names from
`project.yaml`. Module and platform rows appear only when the repo has a `gradle` or `kotlin` target. With an Android app module as well, the block
tells the agent to check a UI change with [`kit preview`](compose-previews.md) before it reaches for an
emulator. When
kit lives in `.kit/`, it also names `./.kit/node_modules/.bin/kit` for a shell without `kit` on PATH.

The block also tells the agent where new tooling goes: a task worth repeating becomes a repo command
(`.kit/commands/<name>.ts`, see [commands.md](commands.md)) instead of a standalone script. A script file
is for a one-off, deleted once it has run.

All of this is opt-in. A repo without the block gets one dim line from `kit doctor` saying how to add it,
never a warning. Once the block is there, `kit doctor` warns when it differs from what the config
generates now (a new target, a new module, a kit upgrade) and `kit doctor --fix` runs the sync.
`kit init` writes the guide with `--agents` or `--hooks`, asks in a terminal (default no), and keeps an
existing block current; `--yes` alone does not add it.

## The hook

`kit agents sync --hooks` adds a `PreToolUse` hook on `Bash` to `.claude/settings.json`, keeping whatever
else the file holds:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "p=\"$CLAUDE_PROJECT_DIR\"/node_modules/.bin/kit; [ -x \"$p\" ] || p=kit; exec \"$p\" agents hook"
          }
        ]
      }
    ]
  }
}
```

The command runs the repo's own kit by path when it is executable, since Claude Code runs hooks (through a
shell) without `node_modules/.bin` on PATH, and falls back to `kit` on PATH in a fresh worktree or a
global-only install. With kit in `.kit/` the path is `"$CLAUDE_PROJECT_DIR"/.kit/node_modules/.bin/kit`. Once
installed, a later `kit agents sync` (or `kit doctor --fix`) keeps the command current without the flag; it
rewrites only commands kit wrote itself (this form, the bare `kit agents hook` of 0.22.0, and the earlier
bare path form) and leaves a custom command that runs `kit agents hook` alone.

`kit agents hook` reads the tool call from stdin and exits 2, with the kit command on stderr, for a direct
build or test:

| The agent runs                              | It is told to run                    |
| ------------------------------------------- | ------------------------------------ |
| `./kotlin build -m core -p jvm`             | `kit build -m core -p jvm`           |
| `./kotlin test --include-classes 'A*'`      | `kit test -- --include-classes 'A*'` |
| `./gradlew build`, `./gradlew :core:test`   | `kit build`, `kit test -m :core`     |
| `./gradlew spotlessCheck` / `spotlessApply` | `kit lint` / `kit format`            |

Everything else passes: `./kotlin run`, any other Gradle task (`:app:installDebug`), a Gradle command that
mixes a kit verb with another task, `kit kotlin build …` and `kit gradle …` (the way to run the wrapper on
purpose), a bare `kotlin` or `gradle` on PATH, and any input the hook cannot read. The Kotlin rule applies
only with `toolchain` in the config, the Gradle one only with `gradle`.

The hook is opt-in because it edits a file Claude Code owns and it only works there; the guide is what
other agents get.

## Remote agent containers

kit writes no SessionStart hook: the script runs before kit is installed, and most of it belongs to the
container and the app. A repo's own script (`.claude/hooks/session-start.sh`) installs the bun the repo
pins, runs the install, sets up the Android SDK when there is a `gradle` target (kit installs no JDK or
Android SDK), and ends with `kit doctor` to list what is still missing. Gate it on `CLAUDE_CODE_REMOTE`
so it does nothing on a laptop. See [DECLINED.md](../DECLINED.md).

## Migrating a repo

`kit agents migrate` prints a prompt for a coding agent that moves an existing repo onto kit. It runs
without a `kit.config.ts` (with a global kit or `bunx @jordond/kit agents migrate`) and writes nothing:

```sh
claude "$(kit agents migrate)"   # an interactive session: the agent stops for your approval
kit agents migrate > migrate.md
kit agents migrate --json        # { prompt, facts }
```

Hand the prompt to an interactive session, not a pipe: the agent asks before it changes anything.

What the prompt has the agent do:

1. Check that the working tree is clean (otherwise stop and ask), and branch off the default branch.
2. Inventory the repo's tooling: what each script does, who calls it, where it goes.
3. Run the existing lint, typecheck, test and build commands for a baseline.
4. Show the plan (config outline, where each script goes, every file it will touch, open questions) and
   wait for an explicit yes.
5. Install kit and write the config.
6. Give every script a kit home: a kind default or a target's verb field, `workspace`, `deploy.before`,
   the `env`, `release` or device blocks, or a repo command in `.kit/commands/<name>.ts` (see
   [commands.md](commands.md)). `package.json` scripts that a kind default runs, and scripts a build
   tool calls, stay as they are.
7. Point CI (through kit's setup action), git hooks and docs at kit, and delete what kit replaced.
8. Run `kit agents sync`, then verify with `kit doctor --ci`, `check`, `test` and `build` against the
   baseline.
9. Report each old script and what replaced it, with one commit per step on the branch.

Behaviour stays the same, secrets stay out of the config and commits, and nothing deploys, releases or
pushes.

kit adds what it can see three directories down from the git root: `package.json` scripts and git hook
keys, scripts under any `scripts/`, `bin/`, `tools/` or `ci/` directory, task runners (Make, just, Task,
Turborepo, Nx), Gradle and Kotlin toolchain wrappers, Worker, Vite, Astro and Docker configs, Fastfiles,
`.env` templates, CI config (GitHub Actions, GitLab, CircleCI, Jenkins, Bitrise, Azure), git hooks and
tool pins. Past 60 findings it gives a count. kit goes in `.kit/` when `.kit/package.json` exists, or for a
Kotlin toolchain project without a root `package.json`. In a repo that already has a config, the prompt
names its targets and says to extend it; a config that does not load stops this command like any other,
so fix it first (`kit config` lists the problems).

## Upgrading

Each kit release ships its `CHANGELOG.md` in the package. `kit agents upgrade` prints a prompt that
hands an agent the entries between the version the repo was on and the one it is on now, and has it
apply them:

```sh
kit upgrade && claude "$(kit agents upgrade)"   # a repo on a kit without the command
claude "$(kit agents upgrade)"                  # one step, once the pinned kit has it
kit agents upgrade --since 0.19.0 --json       # { prompt, facts }
```

The start is `--since`, else the kit pin committed at HEAD when `kit upgrade` moved it in the working
tree; the end is `--to`, else the running kit. With the pin unchanged and a newer release on npm, the
command asks before running `kit upgrade` (package.json, lockfile, install) and starting the new copy for
the prompt; `--yes` skips the question, `--dry-run` only prints the plan. In CI, or with `--json` and no
`--yes`, it upgrades nothing and reports `{ ok: true, action: 'upgrade-available', from, latest }` with a
hint to run `kit agents upgrade --yes` or `kit upgrade`;
with nothing newer it says so and exits 0 (`--json`: `{ ok: true, from, to, entries: [] }`).

The prompt carries the entries as written, lists the repo's own overrides (`.kit/commands` files and
whether each sets `override: true`, targets with `kind: 'custom'` or a verb override), and has the agent
apply the entries that touch the repo (Breaking is mandatory), remove workarounds a release now covers,
run `kit agents sync`, `kit doctor` and `kit check`, then report per entry and name each workaround that
stays as a gap in kit, with `file:line` evidence. It stops for your approval before committing.
The prompt also carries a checklist of leftovers: what `kit doctor` lists under `leftovers`, a Renovate
rule the preset covers, Worker secrets that are optional, hand-rolled Gradle config, and comments or docs
that name a script the repo no longer has.
Every release's section is also the body of its GitHub Release.

### Against a local kit checkout

To try unreleased kit changes in an app without publishing, run the app on a kit checkout with
`KIT_DEV`. Every `kit` (the repo's launcher, a global install, the hook) then runs the checkout's
sources, and repo commands and `kit.config.ts` import `@jordond/kit` from it at run time:

```sh
(cd ~/dev/kit && bun run build)        # the types: .kit/ type-checks against dist/*.d.ts
export KIT_DEV=~/dev/kit               # in the shell the agent starts from, so its commands inherit it
claude "$(kit agents upgrade)"
```

Under `KIT_DEV`, `kit agents upgrade` never runs `kit upgrade`: the range starts at the repo's pin (or
`--since`) and ends at the newest section of the checkout's `CHANGELOG.md`, unreleased ones included
(or `--to`). The prompt tells the agent to leave the pin alone and keep `KIT_DEV` set. `kit check kit`
type-checks `.kit/` against the checkout's `dist/*.d.ts`, so rebuild after changing kit's config schema
or API; without a build it uses the installed release's types.

Two things a build loads from the installed package follow `KIT_DEV` only with help: for the Gradle plugins also
set `KIT_GRADLE_DEV=~/dev/kit/gradle`, and for the Kotlin toolchain plugin copy it in until the next install:
`cp -R ~/dev/kit/toolchain .kit/node_modules/@jordond/kit/`.

CI still runs the pinned release, so push app changes that use new config keys only once that release
is published and pinned.
