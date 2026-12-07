import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KitContext } from '../../cli/command'
import { ExitCode, KitError } from '../errors'
import { maskLine, mintInstallationToken, redact, revokeInstallationToken } from './app-token'
import { downloadArtifact, stageArtifact } from './apply'
import { checkoutSha, git } from './checkout'
import {
  fileRows,
  isTicked,
  markInProgress,
  nameMarker,
  parseRunMarker,
  restoreBox,
  sameMarker,
  type RunMarker,
  type StagedFile,
} from './comment'
import {
  type AcceptEnv,
  type AcceptOptions,
  type PrInfo,
  type RunInfo,
  ghJson,
  ghWrite,
  runProblem,
  sameRepo,
} from './gh'
import { readCredential } from './token'

export interface ApplyResult {
  ok: true
  pr: number
  branch: string
  run: string
  dryRun?: true
  commit?: string
  files: StagedFile[]
}

interface Comment {
  body: string
  user: { login: string }
  issue_url: string
}

const WRITERS = new Set(['admin', 'maintain', 'write'])
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/
/** A branch name git would take but that could confuse a path or a refspec. */
const BRANCH_BAD = /\.\.|\/\/|\/\.|\/$|\.lock(\/|$)|\.$/

const precondition = (message: string, hint?: string): KitError =>
  new KitError(message, hint, ExitCode.precondition)

export interface AppSecrets {
  appId: string | undefined
  privateKeyBase64: string | undefined
}

export interface ApplyInput {
  pr: number
  comment: number
  actor: string
  secrets: AppSecrets
  /** The git remote; default `<server>/<repo>.git`. */
  remote?: string
  fetch?: typeof fetch
}

/** The lines of `git ls-remote` output as [sha, ref]. */
const refLines = (out: string): [string, string][] =>
  out
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((p): p is [string, string] => p.length === 2)

/**
 * `kit accept apply`: the box was ticked. Re-verify everything GitHub says (the comment is editable
 * by anyone who can write), commit the regenerated files as github-actions[bot], and push to the PR
 * branch with a GitHub App token so the commit starts CI.
 *
 * Once the comment is known to be kit's and ticked, any refusal puts the box back with a short
 * reason. The comment is re-read before each write and left alone when its run marker changed.
 */
export async function acceptApply(
  ctx: Pick<KitContext, 'flags' | 'log'>,
  opts: AcceptOptions,
  env: AcceptEnv,
  input: ApplyInput,
): Promise<ApplyResult> {
  const { log } = ctx
  const { repo } = env
  const { actor } = input
  if (!LOGIN.test(actor)) throw new KitError('--actor is not a GitHub login', undefined, ExitCode.usage)
  const dryRun = ctx.flags.dryRun
  const appKey = input.secrets.privateKeyBase64
  if (!dryRun && (!input.secrets.appId || !appKey)) {
    throw new KitError(
      'CI_APP_ID and CI_APP_PRIVATE_KEY_BASE64 are not set',
      'Pass both under secrets: and keep them in the environment (docs/pr-accept.md)',
      ExitCode.config,
    )
  }

  // 1. The actor may write to the repo.
  const perm = await ghJson<{ permission?: string }>(`repos/${repo}/collaborators/${actor}/permission`)
  if (!WRITERS.has(perm.permission ?? ''))
    throw precondition(`${actor} does not have write access to ${repo}`)

  const here = `${env.server}/${repo}/actions/runs/${env.runId}`
  const commentPath = `repos/${repo}/issues/comments/${input.comment}`
  const remote = input.remote ?? `${env.server}/${repo}.git`
  const tmp = mkdtempSync(join(tmpdir(), 'kit-accept-dl-'))
  let cleanup = () => {}
  let minted: string | undefined
  let marker: RunMarker | undefined
  let owned = false // the comment is kit's and ticked: a refusal gives the box back
  let inProgress = false
  try {
    // 2. The comment is kit's, on this PR, and ticked.
    const comment = await ghJson<Comment>(commentPath)
    if (comment.user.login !== 'github-actions[bot]')
      throw precondition('the comment was not written by github-actions[bot]')
    if (!comment.issue_url.endsWith(`/issues/${input.pr}`))
      throw precondition(`the comment is not on #${input.pr}`)
    if (!comment.body.includes(nameMarker(opts.name)))
      throw precondition(`the comment is not the ${opts.name} comment`)
    if (!isTicked(comment.body, opts.title)) throw precondition('the box is not ticked')
    marker = parseRunMarker(comment.body)
    if (!marker) throw precondition('the comment names no run')
    owned = true

    // 3. The PR, the comment and the run agree, and nothing is a fork.
    const pr = await ghJson<{
      number: number
      state: string
      head: { sha: string; ref: string; repo: { full_name: string } | null }
      base: { repo: { full_name: string } | null }
    }>(`repos/${repo}/pulls/${input.pr}`)
    const info: PrInfo = {
      number: pr.number,
      state: pr.state,
      head_sha: pr.head.sha,
      head_ref: pr.head.ref,
      head_repo: pr.head.repo?.full_name ?? null,
      base_repo: pr.base.repo?.full_name ?? null,
    }
    if (info.state !== 'open') throw precondition(`#${input.pr} is not open`)
    if (!sameRepo(info.head_repo, repo) || !sameRepo(info.base_repo, repo)) {
      throw precondition(`#${input.pr} comes from a fork: kit accept only commits to branches of ${repo}`)
    }
    if (!BRANCH.test(info.head_ref) || BRANCH_BAD.test(info.head_ref))
      throw precondition(`the branch name ${JSON.stringify(info.head_ref)} is not accepted`)
    const sha = info.head_sha
    if (marker.sha !== sha)
      throw precondition(
        `the comment is for ${marker.sha.slice(0, 7)} but the branch is at ${sha.slice(0, 7)}`,
      )
    const run = await ghJson<RunInfo>(`repos/${repo}/actions/runs/${marker.run}`)
    if (run.head_sha !== sha)
      throw precondition(`run ${marker.run} ran ${run.head_sha.slice(0, 7)}, not ${sha.slice(0, 7)}`)
    if (!sameRepo(run.head_repository?.full_name, repo))
      throw precondition(`run ${marker.run} is not from ${repo}`)
    const runIssue = runProblem(run, opts.workflow, info.head_ref)
    if (runIssue) throw precondition(`run ${marker.run}: ${runIssue}`)
    // The approval is for the artifact the comment showed, not whatever the run holds now.
    const listed = await ghJson<{ artifacts: { id: number; name: string; expired: boolean }[] }>(
      `repos/${repo}/actions/runs/${marker.run}/artifacts?per_page=100`,
    )
    const current = listed.artifacts.find((a) => a.name === opts.artifact && !a.expired)
    if (!current || String(current.id) !== marker.artifact)
      throw precondition('the artifact is not the one the comment showed (replaced or expired)')

    // Re-read the comment right before writing it; leave it when another run owns it now.
    if (!dryRun) {
      const now = await ghJson<Comment>(commentPath)
      const nowMarker = parseRunMarker(now.body)
      if (!nowMarker || !sameMarker(nowMarker, marker) || !isTicked(now.body, opts.title))
        throw precondition('the comment changed while it was being checked')
      await ghWrite('PATCH', commentPath, markInProgress(now.body, opts.title, here))
      inProgress = true
    }

    // The App must never write the default branch or a protected one. Fail closed.
    const repoInfo = await ghJson<{ default_branch: string }>(`repos/${repo}`)
    if (info.head_ref === repoInfo.default_branch) {
      throw precondition(`${info.head_ref} is the default branch: kit accept never pushes to it`)
    }
    let isProtected: boolean
    try {
      const branch = await ghJson<{ protected?: boolean }>(`repos/${repo}/branches/${info.head_ref}`)
      isProtected = branch.protected !== false
    } catch {
      throw precondition(`could not read branch ${info.head_ref}: refusing to push`)
    }
    if (isProtected) throw precondition(`${info.head_ref} is protected: kit accept never pushes to it`)

    // 4. Check out the head and stage the artifact.
    const checkout = await checkoutSha({ remote, sha, credential: readCredential() })
    cleanup = checkout.cleanup
    await downloadArtifact(marker.run, opts.artifact, tmp)
    const { files, digest } = await stageArtifact({
      checkout: checkout.dir,
      artifact: tmp,
      dir: opts.dir,
      replace: opts.replace,
      pattern: opts.pattern,
    })
    if (digest !== marker.digest) throw precondition('the artifact differs from the one the comment showed')
    if (files.length === 0) throw precondition('nothing to accept: the artifact matches this branch')
    if (!comment.body.includes(fileRows(files)))
      throw precondition('the files to commit differ from the list the comment showed')
    if (dryRun) {
      log.info(`Would commit ${files.length} file(s) to ${info.head_ref}`)
      return { ok: true, pr: input.pr, branch: info.head_ref, run: marker.run, dryRun: true, files }
    }

    // 5. Commit as github-actions[bot], never running a hook.
    const inCheckout = { cwd: checkout.dir }
    await git(
      [
        '-c',
        'user.name=github-actions[bot]',
        '-c',
        'user.email=41898282+github-actions[bot]@users.noreply.github.com',
        'commit',
        '-q',
        '--no-verify',
        '-m',
        `Accept ${opts.title}`,
        '-m',
        `Written by CI run ${marker.run}, accepted by ${actor} in #${input.pr}.`,
      ],
      inCheckout,
    )
    const commit = (await git(['rev-parse', 'HEAD'], inCheckout)).trim()

    // 6. The branch must not have moved while we worked: the exact ref, at the head sha.
    const wanted = `refs/heads/${info.head_ref}`
    let heads: string
    try {
      heads = await git(['ls-remote', '--exit-code', remote, wanted], {
        ...inCheckout,
        credential: readCredential(),
      })
    } catch {
      throw precondition(`${info.head_ref} could not be read on the remote`)
    }
    const found = refLines(heads).find(([, ref]) => ref === wanted)
    if (found?.[0] !== sha) throw precondition(`${info.head_ref} moved while accepting; tick the box again`)

    // 7. Mint the App token and push, without force, through the env credential helper.
    minted = await mintInstallationToken({
      appId: input.secrets.appId!,
      privateKeyBase64: appKey!,
      repo,
      apiUrl: env.apiUrl,
      ...(input.fetch ? { fetch: input.fetch } : {}),
    })
    if (process.env.GITHUB_ACTIONS === 'true') process.stderr.write(`${maskLine(minted)}\n`)
    await git(['push', '--no-verify', remote, `HEAD:${wanted}`], {
      ...inCheckout,
      credential: { env: 'KIT_ACCEPT_TOKEN', value: minted },
    })
    log.success(`Pushed ${commit.slice(0, 7)} to ${info.head_ref}`)
    return { ok: true, pr: input.pr, branch: info.head_ref, run: marker.run, commit, files }
  } catch (e) {
    const message = redact(e instanceof Error ? e.message : String(e), [minted, appKey])
    // Put the box back with a link to this run and the reason, then let the failure through.
    if (!dryRun && owned && marker) {
      try {
        const now = await ghJson<Comment>(commentPath)
        const nowMarker = parseRunMarker(now.body)
        if (nowMarker && sameMarker(nowMarker, marker)) {
          const reason = e instanceof KitError ? message : 'unexpected error'
          await ghWrite('PATCH', commentPath, restoreBox(now.body, opts.title, here, reason))
        } else {
          log.warn('The comment changed meanwhile: left as it is')
        }
      } catch {
        log.warn('Could not restore the box on the comment')
      }
    }
    // Exit 1 once the comment was in progress; a refusal before keeps its own code. No message carries a secret.
    const code = inProgress ? ExitCode.failed : e instanceof KitError ? e.exitCode : ExitCode.failed
    throw new KitError(message, e instanceof KitError ? e.hint : undefined, code)
  } finally {
    // The token is no use after the push, whatever happened: best effort.
    if (minted) {
      await revokeInstallationToken({
        token: minted,
        apiUrl: env.apiUrl,
        ...(input.fetch ? { fetch: input.fetch } : {}),
      })
    }
    cleanup()
    rmSync(tmp, { recursive: true, force: true })
  }
}
