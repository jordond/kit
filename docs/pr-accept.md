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
      workflow: ci.yml
    secrets:
      CI_APP_ID: ${{ secrets.CI_APP_ID }}
      CI_APP_PRIVATE_KEY_BASE64: ${{ secrets.CI_APP_PRIVATE_KEY_BASE64 }}
```

`workflows` names the workflow that uploads the artifact. The permissions are the ceiling the called jobs
get; both jobs use all three.

| Input         | Default                         | Meaning                                                                                                                                                                                           |
| ------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | required                        | The comment's marker id (`<!-- kit-accept:<name> -->`); one sticky comment per name                                                                                                               |
| `dir`         | required                        | The repo-relative directory the artifact's root goes into; not under `.github`                                                                                                                    |
| `artifact`    | the `name`                      | The artifact to download                                                                                                                                                                          |
| `title`       | the `name`                      | The heading and the box label                                                                                                                                                                     |
| `workflow`    | empty (any workflow)            | The workflow file the run must come from, such as `ci.yml`. Recommended. It stops an artifact from an unrelated workflow, not a PR author: a same-repo PR runs its own edit of that workflow file |
| `replace`     | `false`                         | Delete the directory's tracked files first, so a file the run no longer makes is removed                                                                                                          |
| `pattern`     | `^[A-Za-z0-9][A-Za-z0-9._/-]*$` | A regular expression every artifact-relative path must match                                                                                                                                      |
| `environment` | `ci-commit`                     | The environment the `apply` job runs in; it holds the App secrets                                                                                                                                 |
| `bun-version` | the sibling workflows'          | Bun for installing kit                                                                                                                                                                            |
| `runner`      | `ubuntu-latest`                 | The runner of both jobs                                                                                                                                                                           |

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
passes uploads nothing.

Which run conclusion carries the artifact: the artifact decides first. A run with the artifact, whatever its
conclusion (normally `failure`, because the check failed), writes or updates the comment. A run without it
marks an existing comment up to date only when it concluded `success`; a failed, cancelled or unfinished run
without the artifact (it died before uploading) leaves the comment as it is and posts nothing.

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

1. The actor has `admin`, `maintain` or `write` permission on the repo. A refusal here touches nothing.
2. The comment is the bot's, on this PR, for this `name`, with the box ticked and a run marker. From here on,
   any refusal puts the box back, unticked, with a link to the run and a short reason, so a later edit of
   the comment by someone else cannot fire `apply` again.
3. The PR is open and neither its head nor its base is another repository (fork PRs are refused), and its
   branch name is plain (no `..`, `//`, `/.`, leading `-`). The comment's sha is the PR's head. The run named
   in the comment ran that sha, in this repo, was a `pull_request` run for the PR's branch (or a
   `workflow_dispatch` run), and with `workflow` set, came from that file. `comment` applies the same run
   rule, so no box is posted that `apply` would refuse.
4. The artifact is the one the comment showed: the same Actions artifact id, not expired.
5. The comment is re-read right before it is written; when its run marker is no longer the one being applied
   (a newer `comment` run replaced it), it is left alone and nothing is committed. It then goes in progress.
6. The head branch is not the repo's default branch and not protected (`branches/<ref>`); a failed lookup
   refuses.
7. It stages the artifact. The digest of what was downloaded (sha256 over the sorted path and file hashes)
   must equal the digest in the comment's marker, the staged list must be the one the comment showed, and an
   empty result fails. A re-run with overwrite, or a delete and re-upload, after the comment is refused.
8. It commits (`Accept <title>`, body `Written by CI run <run>, accepted by <actor> in #<pr>.`) with
   `--no-verify`.
9. `git ls-remote --exit-code` on the exact ref `refs/heads/<branch>` still gives the head sha; if the
   branch moved, it stops.
10. It mints the token and pushes `HEAD:refs/heads/<branch>`, with no force: a rejected push fails. The
    token is revoked afterwards (`DELETE /installation/token`, best effort) whatever the result.

Any failure after the comment goes in progress puts the box back the same way and exits 1; a refusal before
it exits 4. The App key, the App id and `GH_TOKEN` are read once and removed from kit's environment: `gh`
gets `GH_TOKEN`, git gets only the variable its credential helper reads for the fetch, the `ls-remote` or
the push, and the App key stays in memory for the mint. The git fetch checks objects
(`transfer.fsckObjects`, `fetch.fsckObjects`).

Nothing from the artifact or the branch is executed: git runs with `core.hooksPath=/dev/null`, no user or
system config, `--no-verify`, and kit installs nothing in the checkout.

## Residual risks

- Ticking approves content the comment does not show. The comment lists file names only (at most 60 rows),
  and the content comes from the PR's own code. Review the diff after the commit lands, as with any commit
  on the branch.
- Anyone with write access can tick the box, including the PR's author. kit has no self-approval check.
  Required reviewers with "prevent self-review" on the environment is the control for that.
- The two secrets must be environment secrets only. At repository or organisation level any workflow on a
  same-repo branch can read them. Setting `environment: ''` removes the gate.
- The `workflow` input narrows accidents, not a PR author: a same-repo PR runs its own version of the
  workflow file it names.
- kit refuses the default branch and branches the API reports as protected. Whether that flag covers
  rulesets is unverified, so the App must not be on any bypass list: server-side rules are the real stop. The
  App needs Contents: write on this repo only.
- Artifact extraction by `gh run download` (layout, file modes, zip-slip handling) and delivery of
  environment secrets under caller-named secrets are unproven until a first real run. Do the first run on a
  throwaway PR in the repo, with a small `dir` that holds nothing else, and read the diff of the commit it
  makes.
- The kit that runs these checks comes from the caller's lockfile on the default branch, not from this
  workflow's SHA, so the guards are only as new as the caller's kit pin.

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
