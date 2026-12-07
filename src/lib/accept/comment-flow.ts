import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KitContext } from '../../cli/command'
import { ExitCode, KitError } from '../errors'
import { downloadArtifact, stageArtifact } from './apply'
import { checkoutSha } from './checkout'
import { currentBody, mergedOnlyBody, nameMarker, staleBody, type StagedFile } from './comment'
import {
  type AcceptEnv,
  type AcceptOptions,
  PR_JQ,
  type PrInfo,
  findSticky,
  ghJson,
  ghLines,
  type RunInfo,
  ghWrite,
  runProblem,
  sameRepo,
} from './gh'

export interface CommentResult {
  ok: true
  action: 'none' | 'current' | 'posted' | 'updated'
  pr?: number
  files?: StagedFile[]
}

/** `kit accept comment`: show what the run's artifact would change on the PR whose head is `sha`. */
export async function acceptComment(
  ctx: Pick<KitContext, 'flags' | 'log'>,
  opts: AcceptOptions,
  env: AcceptEnv,
  input: { run: string; sha: string },
): Promise<CommentResult> {
  const { log } = ctx
  if (!/^\d+$/.test(input.run)) throw new KitError('--run must be a run id', undefined, ExitCode.usage)
  if (!/^[0-9a-f]{40}$/.test(input.sha))
    throw new KitError('--sha must be a full commit sha', undefined, ExitCode.usage)

  const prs = await ghLines<PrInfo>(
    `repos/${env.repo}/commits/${input.sha}/pulls?per_page=100`,
    `.[] | ${PR_JQ}`,
  )
  const pr = prs.find(
    (p) =>
      p.state === 'open' &&
      p.head_sha === input.sha &&
      sameRepo(p.head_repo, env.repo) &&
      sameRepo(p.base_repo, env.repo),
  )
  if (!pr) {
    log.info(`No open pull request of ${env.repo} has head ${input.sha.slice(0, 7)}; nothing to do`)
    return { ok: true, action: 'none' }
  }

  // The same run rule as `apply`, so no box is posted that apply would refuse.
  const run = await ghJson<RunInfo>(`repos/${env.repo}/actions/runs/${input.run}`)
  const problem = runProblem(run, opts.workflow, pr.head_ref)
  if (problem) {
    log.info(`Run ${input.run} is not accepted from: ${problem}`)
    return { ok: true, action: 'none', pr: pr.number }
  }

  const marker = nameMarker(opts.name)
  const existing = await findSticky(env.repo, pr.number, marker)
  const artifacts = await ghJson<{ artifacts: { name: string; expired: boolean }[] }>(
    `repos/${env.repo}/actions/runs/${input.run}/artifacts?per_page=100`,
  )
  const has = artifacts.artifacts.some((a) => a.name === opts.artifact && !a.expired)
  if (!has) {
    if (!existing) return { ok: true, action: 'none', pr: pr.number }
    log.info(`Run ${input.run} has no ${opts.artifact} artifact: marking the comment current`)
    if (!ctx.flags.dryRun)
      await ghWrite('PATCH', `repos/${env.repo}/issues/comments/${existing.id}`, currentBody(opts))
    return { ok: true, action: 'current', pr: pr.number }
  }

  const tmp = mkdtempSync(join(tmpdir(), 'kit-accept-dl-'))
  const checkout = await checkoutSha({
    remote: `${env.server}/${env.repo}.git`,
    sha: input.sha,
    credential: { env: 'GH_TOKEN', value: process.env.GH_TOKEN ?? '' },
  })
  try {
    await downloadArtifact(input.run, opts.artifact, tmp)
    const files = await stageArtifact({
      checkout: checkout.dir,
      artifact: tmp,
      dir: opts.dir,
      replace: opts.replace,
      pattern: opts.pattern,
    })
    const body = {
      ...opts,
      sha: input.sha,
      run: input.run,
      runUrl: `${env.server}/${env.repo}/actions/runs/${input.run}`,
    }
    const text = files.length > 0 ? staleBody({ ...body, files }) : mergedOnlyBody(body)
    if (ctx.flags.dryRun) {
      log.info(text)
      return { ok: true, action: existing ? 'updated' : 'posted', pr: pr.number, files }
    }
    if (existing) {
      await ghWrite('PATCH', `repos/${env.repo}/issues/comments/${existing.id}`, text)
      return { ok: true, action: 'updated', pr: pr.number, files }
    }
    await ghWrite('POST', `repos/${env.repo}/issues/${pr.number}/comments`, text)
    return { ok: true, action: 'posted', pr: pr.number, files }
  } finally {
    checkout.cleanup()
    rmSync(tmp, { recursive: true, force: true })
  }
}
