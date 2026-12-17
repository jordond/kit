# Env

One `.env` per repo; `env.schema` (a zod object, usually `.kit/env.ts`) declares each key, and
`env.workerSecrets` / `env.githubSecrets` say which remotes hold it. Keys are secret unless marked
`.meta({ secret: false })`. Values never reach output: only names and statuses are printed.

| Command                                  | Does                                                                                                                                                                                                                                     |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kit env`                                | Copies every key `.env.example` names and `.env` lacks into `.env` with the example's value (a missing `.env` starts as a copy); set lines never change, no config needed. `kit doctor --fix` runs it                                    |
| `kit env push`                           | Every worker in `env.workerSecrets` (`wrangler secret put`) and `env.githubSecrets` (`gh secret set`); lists names, confirms (`--yes` skips), `--dry-run` only lists                                                                     |
| `kit env push --workers`                 | Every worker, GitHub skipped. Exclusive with `--all`, `--target` and `--github`                                                                                                                                                          |
| `kit env push --target <t>` / `--github` | One worker / GitHub only; both flags together push that worker and GitHub                                                                                                                                                                |
| `kit env push --worker-env <name>`       | Workers only, to that wrangler environment (`wrangler secret put --env <name>`); GitHub skipped. Exclusive with `--github`, `--env` and `--all`. A target whose `envs` lack the name is skipped, never pushed to its default environment |
| `kit env push --env <name>`              | GitHub only, and only that environment of `env.githubSecrets.environments` (repeatable; the repo level is skipped). Exclusive with `--workers` and `--all`                                                                               |
| `kit env sync [paths…]`                  | Render every output, or only the named `env.outputs` paths (and validate only the keys they read)                                                                                                                                        |
| `kit env rotate <KEY...> [--push]`       | New generated value in `.env`, outputs re-rendered as `kit env sync` does, then prints where the key lives and the `kit env push …` to run; `--push` runs it                                                                             |

Values a release build needs (a store key, an API URL) are declared in `release.buildValues`, which reuses the
rules of this schema and decides what a release requires: see [Build values](releases.md#build-values).

## Files from a value

An output with `base64` is a file made from one `.env` key, written as the decoded bytes (mode 0600), for a
secret file an app build reads (`google-services.json`, a keystore):

```ts
env: { outputs: { 'apps/android/google-services.json': { base64: 'GOOGLE_SERVICES_B64' } } }
```

Encode the file into `.env` once:

```sh
printf 'GOOGLE_SERVICES_B64=%s\n' "$(base64 < google-services.json | tr -d '\n')" >> .env
```

- Gitignore the path. `kit env sync` leaves the file alone when the key has no value (`skipped`), and
  `kit env check` does not check it then. An invalid value is exit 3 naming the key and path, never the value.
- On CI put the key in the `APP_DOTENV` bundle and render it with `release.before`
  ([releases](releases.md)). One GitHub secret holds at most 48 KB, so keep the file small.
- `kit env sync <path>` renders only that file.

A `.properties` output (or `format: 'properties'`) is written as `java.util.Properties`, which has no quotes: `\` is
`\\`, newline, carriage return, tab and form feed are `\n \r \t \f`, a leading space is `\ `, and anything outside
printable ASCII is `\uXXXX`. `=`, `:`, `#` and `!` in a value are written as they are. Names are letters, digits,
`_`, `.` and `-`. An existing `*.properties` output is re-rendered on upgrade: `kit env check` fails until `kit env sync` is run.
`format: 'dotenv'` keeps the old bytes.

- `kit env rotate --push` covers the default wrangler environment only. A different value for one
  environment: set the key in the shell for that run (`API_SECRET=… kit env push --target edge --worker-env staging`).
- A secret whose CI value differs from the local one takes it from its own `.env` key:
  `{ name: 'MATCH_GIT_URL', from: 'MATCH_GIT_URL_CI' }` beside `'@release'`. `kit env push` and
  `kit release setup` then send `MATCH_GIT_URL_CI` under that name and never overwrite it with `MATCH_GIT_URL`.
- `env.outputs` and `env.workerSecrets` list names on purpose: keep them in one `const` and spread it into both.

## GitHub environments and bundles

`env.githubSecrets` as a list sends every key to the repo level. The object form says which GitHub
environment holds each secret:

```ts
const release = ['@release', 'APP_DOTENV'] // '@release': the release secrets of the configured platforms

githubSecrets: {
  repo: ['DEPLOY_TOKEN'],
  environments: {
    release,
    production: release,
    preview: ['CLOUDFLARE_ACCOUNT_ID', { name: 'CLOUDFLARE_API_TOKEN', from: 'PREVIEW_CLOUDFLARE_API_TOKEN' }],
  },
  bundles: {
    APP_DOTENV: { match: '^PVCR_(API_URL|SENTRY_DSN|REVENUECAT_IOS|REVENUECAT_ANDROID)=' },
  },
}
```

- A secret is a name (the `.env` key of the same name) or `{ name, from }`: the GitHub secret `name`
  takes the value of the `.env` key `from`. Use it when one name holds a different value per
  environment, like a preview deploy token.
- `'@release'` in a list stands for the release secrets kit derives from `release`: the iOS and
  Android names of the configured platforms, `SENTRY_AUTH_TOKEN` when a platform sets `sentry`, and
  `MATCH_GIT_BASIC_AUTHORIZATION` for iOS. It expands in place, so the example's `release` const can
  be `['@release', 'APP_DOTENV']`. A name the same list gives outright (`{ name, from }`) keeps its
  own entry. Adding a platform or `sentry` later adds its names to every scope that lists the token
  on the next push. It is a config error without `release.ios` or `release.android`, and any other
  name starting with `@` is rejected.
- A bundle is one secret built from several `.env` lines, written as `KEY=value` lines, each ending
  in a newline, quoted the way kit writes `.env`. `pick` names keys; `match` is a regular expression
  tested against each key the root `.env` file sets (and against `KEY=`, so a pattern written for a
  `.env` line works); a variable that is only in the shell or the CI job never matches. Picked keys
  come first, then matches in `.env` order; a key with no value is left out. List the bundle's
  name under `repo` or an environment like any key. It is what `mobile-distribute.yml` reads as
  [`APP_DOTENV`](releases.md).
- `kit env push --github` runs `gh secret set NAME --env ENV` for each environment, value on stdin.
  The listing before the confirm (and under `--dry-run`) shows `environment/NAME` for those, and
  `--json` outcomes carry `environment`.
- An environment must already exist. kit stops (exit 4, naming it) before it sets anything and never
  creates one: whoever creates an environment sets its protection rules, so create it under the
  repo's Settings → Environments. When `gh` cannot list the environments, nothing is sent to an
  environment, with `--yes` too.
- Config errors (exit 3): a field the object form does not have, a bundle with neither `pick` nor
  `match`, a bundle that no scope lists, a name listed twice in one scope, and, with `env.schema`,
  a key the schema does not declare (the release secrets kit defines are known; the list form's
  plain names are not checked). A bundle that ends up with no line is an error when pushing.
- `kit env check --workers [targets…]` also checks the deployed Workers: per target in
  `env.workerSecrets` (all, or the ones named; an unknown name exits 2 and lists the valid ones) it
  runs `wrangler secret list --format json` from the target's dir, with the Cloudflare account
  pinned, and compares names. `--env <name>` is passed to wrangler. A missing name is an error
  pointing at `kit env push --target <target>`; a list that cannot be read (no auth, Worker not
  deployed) is an error with wrangler's stderr tail, never a pass. Opt-in: without the flag nothing
  touches Cloudflare, and `--schema-only` with `--workers` exits 2. `--json` adds
  `workers: { <target>: { status: 'ok' | 'missing' | 'error', missing, optionalMissing, error? } }`,
  and any non-`ok` target makes `ok` false (exit 3, like the other checks). A name written
  `{ name, optional: true }` that the Worker lacks is a warning: it is listed in `optionalMissing`
  and the status stays `ok`. As a deploy gate:
  `deploy: { before: ['env sync', 'env check --workers edge'] }`.
- An optional Worker secret is an entry `{ name: 'AUDIO_PROVIDER_API_KEY', optional: true }` in the
  target's list, beside plain names: `workerSecrets: { edge: ['API_SECRET', { name: 'AUDIO_PROVIDER_API_KEY', optional: true }] }`.
  `kit env push` skips it with a dim `skipped (optional, not in .env)` line (status `skipped-optional` in `--json`) when `.env` has no value
  (a plain name with no value shows `skipped-empty`), and pushes it when there is one. `.env` does not
  require it, and `kit env rotate` treats it like any other name.
- `kit env check` and `kit doctor` (`github-secrets`) compare names per scope. A `repo` name must be
  at the repo level (an org secret shared with the repo counts); an environment's name must be in
  that environment, reported as `production/NAME` when it is not. A repo-level copy of a secret the
  config places only in environments is flagged `stale repo copy; delete after verifying`. The list
  form keeps the old rule: any scope counts.
- When a workflow job calls `mobile-distribute.yml`, the secrets it passes (the release secrets and
  `APP_DOTENV`) are expected where that job runs: the `environment` input, and `production` when
  `track` is `prod`, `operation` is `rollout`, or either is an expression. A repo or org secret
  reaches every job, so it satisfies those. `--json` lists `scopes`, `staleRepo` and
  `missingEnvironments` under `github`.
- The caller has to name each release secret under `secrets:` even when its value is kept only in an
  environment: the job gets an environment's secret only under a name the caller passes (see
  [Releases](releases.md#ci)). A job that can run a release (`operation` unset, `release` or an
  expression) and leaves out a release secret of its `platform` fails the check, with or without `gh`:
  `GitHub secrets not passed to mobile-distribute.yml: …`. `--json` lists them as `unpassed` under
  `github`.
- `kit env rotate --push` treats GitHub as holding a key when a secret takes its value by name, by
  `from`, or through a bundle. It pushes only the environments that hold the key (`--env <name>`);
  when the repo level holds it too, it pushes every GitHub scope.
- A workflow that passes a secret under another name (`APP_DOTENV: ${{ secrets.MYAPP_ENV }}`) is
  checked under the name the repo holds, `MYAPP_ENV`.

## Rotating

`kit env rotate` only takes keys whose schema says how to make them:

```ts
INTERNAL_API_SECRET: z.string().min(32).meta({ generate: 'hex' }),             // 32 random bytes, hex
SESSION_KEY: z.string().meta({ generate: 'base64url', length: 48 }),           // length is in bytes
INSTALL_ID: z.uuid().meta({ generate: 'uuid' }),
```

- The new value is checked against the key's own rule before anything is written; only that line of
  `.env` changes (comments, order, quotes and line endings stay), and a key `.env` lacks is added.
- kit reads `.env` the way dotenv and Bun do: on an unquoted value ` #` starts a comment
  (`KEY=value # note` is `value`, `KEY= # note` is empty), a `#` inside `'…'`, `"…"` or backticks is
  part of the value, `"…"` turns `\n` / `\r` into line breaks, and `\$` is a literal `$`. kit itself
  never expands `$NAME`, but Bun (which loads `.env` before kit starts) does, so write a literal
  dollar as `\$`.
- When kit writes a value (`env init`, `env rotate`, rendered outputs) it quotes one that holds a
  `#`, has spaces at either end or starts with a quote, writes a multi-line value as `"…\n…"`, and in
  `.env` writes `$` as `\$` (`.dev.vars` keeps `$` raw: wrangler does not expand there). It refuses
  (exit 3, naming the key) a value no reader would get back intact: one that needs quotes and holds
  `'`, `"` and a backtick or ends in a backslash, a multi-line value holding `"` or a literal `\n`,
  and in `.env` one ending in `\$`. Base64-encode such a value.
- `kit env check`, `kit env push` and `kit doctor` warn about hand-written `.env` lines that Bun, dotenv
  and kit read differently (names and line numbers only): a `#` inside an unquoted value, an unescaped
  `$`, a quote that does not close on its line. What runs locally and what `kit env push` sends could
  differ there; the warning says how to write the line. `kit env check --json` lists them under
  `ambiguous`.
- It confirms first, since the old value stops working once the new one is pushed (`--yes` skips).
  `--dry-run` writes nothing and lists what would rotate and where it would be pushed.
- `--push` pushes every secret of the remotes that hold the key. The remotes are listed first (a
  remote kit cannot list stops the run, with `--yes` too) and one confirm covers rotating and pushing,
  so nothing is written until the push can go ahead.
- `--json` reports `{ rotated: [{ key, destinations }], pushed }`, never a value. When `.env` holds
  a new value that is not on its remotes yet, `pending` is the command that finishes the job; the
  same note goes to stderr.
- Before kit runs `wrangler` from a worker target (`env push`, `logs`, `db`, `release rollback`,
  previews) it installs that target's dependencies when wrangler is not in its `node_modules`, so a
  fresh clone does not fall through to a global `wrangler` or a Volta shim. A target that still has
  no wrangler afterwards is an error naming the fix (`<pm> add -D wrangler`).
- A key without `generate` belongs to a provider: rotate it there, update `.env`, then `kit env push`.
