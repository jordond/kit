# Cloudflare workers

For worker targets: kind `worker`, and a target of any other kind with a wrangler config
(`wrangler.jsonc`, `wrangler.json`, `wrangler.toml`) in its directory. Every command runs wrangler from the target's directory with
`CLOUDFLARE_ACCOUNT_ID` pinned from `cloudflare.accountId`.

A Worker built by Vite (the Cloudflare Vite plugin: `vp build && wrangler deploy`) is `kind: 'vite'`
with a wrangler config in its directory. It is a worker target like any other: preview, rollback,
logs, secrets (`workerSecrets`), D1 and the account (`doctor` asks for wrangler, `'from-wrangler'`
reads its `account_id`) all work for it, and it keeps the `build`, `dev` and `deploy` scripts of its
kind.

**Dev registry.** `kit dev` sets `CLOUDFLARE_DEV_REGISTRY_PATH=<repo root>/.wrangler/dev-registry`
for every worker target's dev server, unless the variable is already set in the environment. wrangler
and the Cloudflare Vite plugin otherwise register in different directories, so a service binding from
a Vite app could not find a Worker run by `wrangler dev`. Delete the `CLOUDFLARE_DEV_REGISTRY_PATH=`
prefix from your `dev` scripts. Add `.wrangler` to `.gitignore`. The registry applies to `kit dev`
only: a `wrangler dev` you start by hand uses wrangler's own default, unless you export
`CLOUDFLARE_DEV_REGISTRY_PATH=<repo root>/.wrangler/dev-registry` first.

| Command                                              | Does                                                                                                                                                                        |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kit deploy <target> --preview [--comment]`          | `wrangler versions upload`: a new version, production traffic untouched. The preview URL is the only thing on stdout (`--json`: `{ ok, target, env, url, version, alias }`) |
| `kit release rollback <service> [--to <version-id>]` | `wrangler rollback` to the last deployment with different code, for a service whose `deploy` is `kit deploy <worker target>`; confirms first (`--yes` skips)                |
| `kit logs <target> [-- <wrangler tail flags>]`       | `wrangler tail`, attached to the terminal; Ctrl-C stops                                                                                                                     |
| `kit open <target> [--print]`                        | The worker's Cloudflare dashboard page; `--print` or `--json` writes the URL instead                                                                                        |
| `kit db backup [--remote] [--out <file>]`            | `wrangler d1 export` to `backups/<db>-<UTC timestamp>.sql`; prints the path                                                                                                 |
| `kit db restore <file> [--remote]`                   | Load a backup: locally it replaces the database; remotely the database must be empty                                                                                        |
| `kit db seed [--remote]`                             | Run the file named by `cloudflare.d1.<db>.seed` (relative to the repo root)                                                                                                 |
| `kit db reset`                                       | Local only: delete the local database, re-apply migrations, then seed if configured                                                                                         |

- `--preview` takes one worker target, honours `--env` and `deploy.before`, and aliases the preview
  to the branch (`feat/login` → `feat-login-<worker>.<subdomain>.workers.dev`); with no usable branch
  name the URL is the per-version one. A target with a custom `deploy` command runs its `build`
  first (and needs one: exit 2 otherwise), as does a target of any other kind (`vite` and `astro` default to
  the `build` script); `deploy: false` has no preview.
- `--no-build` uploads what is already built: no `build` command runs (and a custom or non-worker
  target no longer needs one). If the wrangler config names `assets.directory` or `main` and it is
  missing, exit 4 says so; if it names neither, kit trusts you. `--dry-run --json` shows `build: false`
  and a plan without the build.
- `--alias <name>` replaces the branch-derived alias, sanitised the same way (lowercased, other
  characters become `-`, must start with a letter, cut to fit a DNS label with `<worker>`); an invalid
  one exits 2. Both flags need `--preview`.
- Arguments after `--` go to `wrangler versions upload` after kit's own (`-- --tag pr-12 --message "..."`).
  Do not pass `--preview-alias` there; use `--alias`.
- `--json` prints `{ ok, target, env, url, version, alias }`: `url` is the alias URL when the upload
  has one, else the per-version URL (`null` when wrangler printed none), so a workflow reads it from
  stdout instead of `WRANGLER_OUTPUT_FILE_PATH`.
- `--comment` posts the URL on the branch's pull request with `gh`, and on the next preview updates
  that comment: only one the `gh` user wrote that opens with kit's marker. With no pull request it
  warns; any other `gh` failure exits 1, after the URL is printed (`comment: 'failed'`, `ok: false`).
  A pull request workflow that builds, adds screenshots to the output, then uploads exactly that:

```yaml
- run: kit build site
- run: bun run screenshots # writes into the build output
- id: preview
  run: |
    url=$(kit deploy site --preview --no-build --alias "pr-$PR" --json \
      -- --tag "pr-$PR" --message "PR #$PR @ $SHA" | jq -r .url)
    echo "url=$url" >> "$GITHUB_OUTPUT"
```

- `kit release rollback` works out the version itself: every `wrangler secret put` (`kit env push`)
  is a deployment, so "the previous deployment" would only undo the last secret. kit picks the last
  deployment whose code differs from what is live, shows its id and date, and warns when secrets
  changed since then: their values go back too, so run `kit env push` afterwards. `--to` names a
  version outright, and is required while a gradual deployment is live (exit 4 lists the candidates). Git tags are never moved or deleted: it names the `<service>/v*` tag that no
  longer matches production. A service whose deploy is not a worker exits 2.
- `kit db restore`: a backup carries the schema and the applied-migrations table, so it loads into
  an empty database only. Locally kit deletes the database first (after a confirm, like `reset`).
  Remotely it checks the database has no tables and exits 4 naming them if it does; kit never drops
  remote tables.
- `kit db backup` warns when git does not ignore the file it wrote: a `--remote` dump is production
  data. `kit init` adds `backups/` to `.gitignore`.
- `kit db reset` and a local restore stop (exit 1, "layout not recognised") rather than report a
  reset that deleted nothing, when wrangler's local state is not where kit expects it.
- `kit db` commands take `--db`; a `--remote` write confirms first (`--yes` answers), and
  `kit db reset --remote` is a usage error.
- `kit db restore --remote` asks for more than a yes: it shows the command and has you type the
  database's name. `--yes` does not skip it, and without a terminal it exits 2 (CI cannot restore
  into a deployed database). Ctrl-C exits 130, any other answer exits 1, nothing written.
- With `cloudflare.accountId: 'from-env'`, a command that reaches the account exits 3 unless
  `CLOUDFLARE_ACCOUNT_ID` names one account; see [CONFIG.md](CONFIG.md#cloudflare).
- `kit logs` has no `--json` document (exit 2): for JSON lines use `kit logs <target> -- --format json`.
- `--dry-run` runs nothing in any of them.
