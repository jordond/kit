# PR accept

CI regenerates a checked-in directory (generated code, a licence list, snapshots) and fails when the branch
is stale. `pr-accept.yml` turns that failure into one click: a comment on the pull request lists what
changed, with a tick-box, and ticking it commits the regenerated files to the PR branch. The commit is made
as a GitHub App, so it starts CI; a push with `GITHUB_TOKEN` does not, and a personal access token is tied to
a person.

The unit is one CI artifact whose root is one repo directory. Two commands do the work, and the reusable
workflow wires them to GitHub:

- `kit accept comment` runs when the CI run finishes. It finds the open PR of this repo whose head is the
  run's sha, downloads the artifact, stages it over `--dir` in a throwaway checkout of that sha, and posts (or
  updates) one sticky comment with the staged files and the box. A run with no artifact marks an existing
  comment up to date and otherwise says nothing.
- `kit accept apply` runs when the box is ticked. It checks everything again, commits the staged files as
  `github-actions[bot]` and pushes them to the PR branch with a short-lived App token.

Both are for CI. They read `GH_TOKEN`, `GH_REPO`, `GITHUB_SERVER_URL` and `GITHUB_RUN_ID`; `apply` also reads
`CI_APP_ID` and `CI_APP_PRIVATE_KEY_BASE64`. Neither needs a kit project. Stdout holds the result (`--json` is
one document), logs go to stderr.

## The caller workflow

```yaml
name: pr-accept

on:
  workflow_run:
    workflows: [ci]
    types: [completed]
  issue_comment:
    types: [edited]

jobs:
  accept:
    uses: jordond/kit/.github/workflows/pr-accept.yml@<sha> # vX.Y.Z
    permissions:
      contents: read
      actions: read
      pull-requests: write
    with:
      name: codegen
      dir: src/generated
      title: Generated code
    secrets:
      CI_APP_ID: ${{ secrets.CI_APP_ID }}
      CI_APP_PRIVATE_KEY_BASE64: ${{ secrets.CI_APP_PRIVATE_KEY_BASE64 }}
```

`workflows` names the workflow that uploads the artifact. The permissions are the ceiling the called jobs
get; both jobs use all three.

| Input         | Default                         | Meaning                                                                                               |
| ------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `name`        | required                        | The comment's marker id (`<!-- kit-accept:<name> -->`); one sticky comment per name                   |
| `dir`         | required                        | The repo-relative directory the artifact's root goes into; not under `.github`                        |
| `artifact`    | the `name`                      | The artifact to download                                                                              |
| `title`       | the `name`                      | The heading and the box label                                                                         |
| `workflow`    | empty (any workflow)            | The workflow file the run must come from, such as `ci.yml`, compared with the run's path. Recommended |
| `replace`     | `false`                         | Delete the directory's tracked files first, so a file the run no longer makes is removed              |
| `pattern`     | `^[A-Za-z0-9][A-Za-z0-9._/-]*$` | A regular expression every artifact-relative path must match                                          |
| `environment` | `ci-commit`                     | The environment the `apply` job runs in; it holds the App secrets                                     |
| `bun-version` | the sibling workflows'          | Bun for installing kit                                                                                |
| `runner`      | `ubuntu-latest`                 | The runner of both jobs                                                                               |

Two calls with different `name` values give two comments. The `issue_comment` run is spawned for every edited
comment on every PR and skipped by the job's `if` unless it is kit's comment with the box ticked.

Both jobs check out the repo's default branch only (never the PR branch) and install kit from its lockfile,
so nothing from the PR or the artifact is ever executed. The `comment` job has no environment and no secrets;
only `apply` runs in `environment` and sees them.

## The CI upload

Upload the directory after a failed check, only when it is stale:

```yaml
- name: Regenerate and check
  id: gen
  run: |
    kit codegen
    git diff --quiet -- src/generated
  continue-on-error: true

- uses: actions/upload-artifact@<sha> # vX
  if: steps.gen.outcome == 'failure'
  with:
    name: codegen
    path: src/generated/
    if-no-files-found: error

- if: steps.gen.outcome == 'failure'
  run: exit 1
```

`path: <dir>/` makes the artifact's root the directory, which is what `kit accept` expects. A run that
passes uploads nothing, and `comment` then marks the comment up to date.

## Creating the GitHub App

1. Create an App (Settings, Developer settings, GitHub Apps) with the repository permission **Contents:
   Read and write**. No webhook is needed.
2. Install it on the repo (or the organisation, limited to the repo).
3. Generate a private key. Store the App id as `CI_APP_ID` and the key as `CI_APP_PRIVATE_KEY_BASE64`, the
   `.pem` encoded on one line: `base64 < key.pem | tr -d '\n'`. It is base64 because `.env` and
   `kit env push` hold single-line values.
4. Give it Contents: write on this repo only, and do not put the App on any branch-protection or ruleset
   bypass list: its push stays subject to the same rules as anyone's.

kit mints the token itself with `node:crypto`: an RS256 JWT for the App (valid five minutes), the repo's
installation, then an installation token limited to this repo with `contents: write`. The token and the key
never reach a command line, a log or an error message; the token is masked with `::add-mask::`, and git gets
it through a credential helper that reads an environment variable.

Keep the two secrets in an environment (default `ci-commit`), so only the `apply` job can read them and the
environment's rules (reviewers, branch limits) can gate it. `kit env push` sets them from `.env`:

```ts
env: {
  githubSecrets: {
    environments: {
      'ci-commit': ['CI_APP_ID', 'CI_APP_PRIVATE_KEY_BASE64'],
    },
  },
},
```

See [Env](env.md#github-environments-and-bundles) for the keys. Whether an environment's secrets reach the
job when the caller names them under `secrets:` follows what
[`mobile-distribute.yml`](releases.md#ci) documents (the job gets an environment's secret only under a name
the caller passes), but it is unproven for this workflow: check it on the first real run.

## What `apply` checks

Anyone with write access can edit the bot's comment, so the comment is only a prompt. `apply` verifies:

1. The run is a `pull_request` run for the PR's branch (or a `workflow_dispatch` run), and with `workflow` set,
   from that workflow file. `comment` applies the same rule, so no box is posted that `apply` would refuse.
2. The actor has `admin`, `maintain` or `write` permission on the repo.
3. The PR is open and neither its head nor its base is another repository (fork PRs are refused), and the
   comment is the bot's, on this PR, with the box ticked. The run named in the comment ran the PR's current
   head sha, in this repo. Then it marks the comment in progress.
4. The head branch is not the repo's default branch and not protected (`branches/<ref>`); a failed lookup
   refuses.
5. It stages the artifact; an empty result fails.
6. It commits (`Accept <title>`, body `Written by CI run <run>, accepted by <actor> in #<pr>.`) with
   `--no-verify`.
7. `git ls-remote` still gives the head sha for the branch; if the branch moved, it stops.
8. It mints the token and pushes `HEAD:refs/heads/<branch>`. There is no force push: a rejected push fails.

Any failure after step 3 puts the box back, unticked, with a link to the failed run, and exits 1.

Nothing from the artifact or the branch is executed: git runs with `core.hooksPath=/dev/null`, no user or
system config, `--no-verify`, and kit installs nothing in the checkout.

## Limits

- At most 2000 files, 5 MiB per file and 50 MiB in total.
- Every entry must be a regular file; symlinks are refused. A path must match `pattern`, and may not hold a
  `..`, `.git`, `.gitattributes` or `.gitmodules` segment. `dir` may not be absolute, hold `..`, start with
  `.github`, or pass through a symlink.
- Same-repo pull requests only. A fork PR gets no comment.
- The comment lists at most 60 files (`A`, `M` or `D` rows), with characters outside letters, digits and
  ` ._/+-` shown as `?`.
- Content is not validated beyond `pattern`.

What stays a repo's own: a Renovate auto-commit when only versions moved, per-library tables, image previews
in the comment.

## A codegen recipe

A repo whose `kit check` fails when generated code is stale:

```yaml
# ci.yml, in the job that runs the check
- run: kit codegen
- run: git diff --exit-code -- src/generated
```

Make the diff step's failure upload `src/generated/` as in [The CI upload](#the-ci-upload), call
`pr-accept.yml` with `name: codegen, dir: src/generated, replace: true`, and a stale PR gets a comment whose
box commits the regenerated files. `replace: true` is right for a directory the generator owns completely;
leave it off when the directory also holds files the artifact does not make.
