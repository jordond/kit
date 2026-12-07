import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KitContext } from '../../cli/command'
import { ExitCode, KitError } from '../errors'
import { maskLine, mintInstallationToken, redact } from './app-token'
import { downloadArtifact, stageArtifact } from './apply'
import { checkoutSha, git } from './checkout'
import { isTicked, markInProgress, nameMarker, parseRunMarker, restoreBox, type StagedFile } from './comment'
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

/**
 * `kit accept apply`: the box was ticked. Re-verify everything GitHub says (the comment is editable
 * by anyone who can write), commit the regenerated files as github-actions[bot], and push to the PR
 * branch with a GitHub App token so the commit starts CI.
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
  if (!dryRun && (!input.secrets.appId || !input.secrets.privateKeyBase64)) {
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

  // 2. The PR, the comment and the run agree, and nothing is a fork.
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
  if (!BRANCH.test(info.head_ref))
    throw precondition(`the branch name ${JSON.stringify(info.head_ref)} is not accepted`)
  const sha = info.head_sha

  const comment = await ghJson<Comment>(`repos/${repo}/issues/comments/${input.comment}`)
  if (comment.user.login !== 'github-actions[bot]')
    throw precondition('the comment was not written by github-actions[bot]')
  if (!comment.issue_url.endsWith(`/issues/${input.pr}`))
    throw precondition(`the comment is not on #${input.pr}`)
  if (!comment.body.includes(nameMarker(opts.name)))
    throw precondition(`the comment is not the ${opts.name} comment`)
  if (!isTicked(comment.body, opts.title)) throw precondition('the box is not ticked')
  const marker = parseRunMarker(comment.body)
  if (!marker) throw precondition('the comment names no run')
  if (marker.sha !== sha)
    throw precondition(`the comment is for ${marker.sha.slice(0, 7)} but the branch is at ${sha.slice(0, 7)}`)
  const run = await ghJson<RunInfo>(`repos/${repo}/actions/runs/${marker.run}`)
  if (run.head_sha !== sha)
    throw precondition(`run ${marker.run} ran ${run.head_sha.slice(0, 7)}, not ${sha.slice(0, 7)}`)
  if (!sameRepo(run.head_repository?.full_name, repo))
    throw precondition(`run ${marker.run} is not from ${repo}`)
  const runIssue = runProblem(run, opts.workflow, info.head_ref)
  if (runIssue) throw precondition(`run ${marker.run}: ${runIssue}`)

  const here = `${env.server}/${repo}/actions/runs/${env.runId}`
  const commentPath = `repos/${repo}/issues/comments/${input.comment}`
  if (!dryRun) await ghWrite('PATCH', commentPath, markInProgress(comment.body, opts.title, here))

  const remote = input.remote ?? `${env.server}/${repo}.git`
  const readCred = { env: 'GH_TOKEN', value: process.env.GH_TOKEN ?? '' }
  const secrets = [input.secrets.privateKeyBase64]
  const tmp = mkdtempSync(join(tmpdir(), 'kit-accept-dl-'))
  let cleanup = () => {}
  let minted: string | undefined
  try {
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

    // 3. Check out the head and stage the artifact.
    const checkout = await checkoutSha({ remote, sha, credential: readCred })
    cleanup = checkout.cleanup
    await downloadArtifact(marker.run, opts.artifact, tmp)
    const files = await stageArtifact({
      checkout: checkout.dir,
      artifact: tmp,
      dir: opts.dir,
      replace: opts.replace,
      pattern: opts.pattern,
    })
    if (files.length === 0) throw precondition('nothing to accept: the artifact matches this branch')
    if (dryRun) {
      log.info(`Would commit ${files.length} file(s) to ${info.head_ref}`)
      return { ok: true, pr: input.pr, branch: info.head_ref, run: marker.run, dryRun: true, files }
    }

    // 4. Commit as github-actions[bot], never running a hook.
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

    // 5. The branch must not have moved while we worked.
    const heads = await git(['ls-remote', remote, `refs/heads/${info.head_ref}`], {
      ...inCheckout,
      credential: readCred,
    })
    if (heads.trim().split(/\s+/)[0] !== sha)
      throw precondition(`${info.head_ref} moved while accepting; tick the box again`)

    // 6. Mint the App token and push, without force, through the env credential helper.
    minted = await mintInstallationToken({
      appId: input.secrets.appId!,
      privateKeyBase64: input.secrets.privateKeyBase64!,
      repo,
      apiUrl: env.apiUrl,
      ...(input.fetch ? { fetch: input.fetch } : {}),
    })
    if (process.env.GITHUB_ACTIONS === 'true') process.stderr.write(`${maskLine(minted)}\n`)
    await git(['push', '--no-verify', remote, `HEAD:refs/heads/${info.head_ref}`], {
      ...inCheckout,
      credential: { env: 'KIT_ACCEPT_TOKEN', value: minted },
    })
    log.success(`Pushed ${commit.slice(0, 7)} to ${info.head_ref}`)
    return { ok: true, pr: input.pr, branch: info.head_ref, run: marker.run, commit, files }
  } catch (e) {
    // Put the box back with a link to this run, then let the failure through.
    if (!dryRun) {
      try {
        const now = await ghJson<Comment>(commentPath)
        await ghWrite('PATCH', commentPath, restoreBox(now.body, opts.title, here))
      } catch {
        log.warn('Could not restore the box on the comment')
      }
    }
    // Exit 1 for every failure after the box went in progress; no message carries a secret.
    const message = e instanceof Error ? e.message : String(e)
    throw new KitError(
      redact(message, [minted, ...secrets]),
      e instanceof KitError ? e.hint : undefined,
      ExitCode.failed,
    )
  } finally {
    cleanup()
    rmSync(tmp, { recursive: true, force: true })
  }
}
