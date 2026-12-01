# Dependencies

`kit deps` lists and updates npm packages with bun.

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
