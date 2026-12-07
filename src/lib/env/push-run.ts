import type { Flags } from '../../cli/command'
import type { KitConfig } from '../../config/schema'
import { ensureWrangler, pinCloudflareAccount } from '../cloudflare'
import { ExitCode, KitError } from '../errors'
import type { Logger } from '../log'
import { confirm } from '../prompt'
import { githubSecretsModel } from './github-config'
import {
  executePush,
  GITHUB,
  githubEnvironments,
  githubScopeDestination,
  keyLabel,
  type PlannedDestination,
  planPush,
  workerDestination,
} from './push'
import type { EnvValues } from './schema'

/**
 * One `kit env push` run: pick destinations, list, summarise, confirm, push. Shared by
 * `kit env push` and `kit env rotate --push`, so both follow the same listing and failure rules.
 * Split into a read-only preflight and the puts, so `rotate` can preflight before it writes `.env`.
 * Prints names and statuses only (to stderr, and not at all under --json); the caller writes the
 * JSON document and sets the exit code from the report.
 */

/** Which remotes a push covers; mirrors the `kit env push` flags. */
export interface PushSelection {
  /** One worker target. */
  target?: string
  /** GitHub Actions secrets. Alone: GitHub only. With `target`: both. */
  github?: boolean
  /** Only these GitHub environments (implies `github`; the repo level is skipped). */
  environments?: string[]
  /** Every worker, GitHub skipped. */
  workers?: boolean
  /** Every worker and GitHub: the same as an empty selection. */
  all?: boolean
  /** The wrangler environment (`wrangler --env`) to push worker secrets to; GitHub is skipped. */
  workerEnv?: string
}

export interface PushReport {
  ok: boolean
  dryRun: boolean
  /** `output` is the redacted child output of a failed put. */
  outcomes: {
    destination: string
    environment?: string
    workerEnv?: string
    key: string
    status: string
    output?: string
  }[]
}

type PushCtx = { flags: Flags; log: Logger }

/** The read-only half of a push: the remotes listed and every key classified. Nothing is written yet. */
export interface PushPreflight {
  plans: PlannedDestination[]
  /** How many keys would be put. */
  count: number
  /** Remotes kit could not list (and `--yes` was not given). */
  listFailed: string[]
}

/** `github (production)` for an environment's plan, `edge (staging)` for a wrangler environment, else the name. */
const remoteLabel = (p: PlannedDestination): string => {
  const env = p.destination.environment ?? p.destination.workerEnv
  return env ? `${p.destination.name} (${env})` : p.destination.name
}

/** The worker label, or `github` (its scopes are listed apart). */
const remoteLabelOf = (p: PlannedDestination): string =>
  p.destination.name === GITHUB ? GITHUB : remoteLabel(p)

/** `edge, github (release, production)`: each remote once, GitHub with the environments it covers. */
function remotes(plans: PlannedDestination[]): string {
  const names = [...new Set(plans.map((p) => remoteLabelOf(p)))]
  return names
    .map((name) => {
      if (name !== GITHUB) return name
      const scopes = plans.filter((p) => p.destination.name === GITHUB)
      const environments = scopes.flatMap((p) =>
        p.destination.environment ? [p.destination.environment] : [],
      )
      if (!environments.length) return name
      const repo = scopes.some((p) => !p.destination.environment)
      return `${name} (${[...(repo ? ['repo'] : []), ...environments].join(', ')})`
    })
    .join(', ')
}

/** Usage error (exit 2) for a wrangler environment name that is empty (an unset shell variable) or an option. */
export function assertWorkerEnvName(name: string, flag = '--worker-env'): void {
  if (!name.trim()) {
    throw new KitError(
      `${flag} needs a name, got an empty value`,
      'An unset shell variable expands to nothing: kit env push --target <t> --worker-env staging',
      ExitCode.usage,
    )
  }
  if (name.trim().startsWith('-')) {
    throw new KitError(
      `${flag} name "${name}" starts with "-"`,
      'Give the wrangler environment name',
      ExitCode.usage,
    )
  }
}

/** Usage error (exit 2) for flags that contradict each other. */
export function assertSelection(sel: PushSelection): void {
  const clash = (a: string, b: string, hint: string): never => {
    throw new KitError(`--${a} and --${b} are exclusive`, hint, ExitCode.usage)
  }
  if (sel.workerEnv !== undefined) {
    assertWorkerEnvName(sel.workerEnv)
    if (sel.github) clash('worker-env', 'github', 'GitHub has no wrangler environments')
    if (sel.environments?.length) clash('worker-env', 'env', '--env is the GitHub environment')
    if (sel.all) clash('worker-env', 'all', 'kit env push --target <t> --worker-env <name>')
  }
  if (sel.all && sel.target) clash('all', 'target', 'kit env push --all')
  if (sel.workers && sel.all) clash('workers', 'all', 'kit env push --workers')
  if (sel.workers && sel.target) clash('workers', 'target', 'kit env push --workers')
  if (sel.workers && sel.github)
    clash('workers', 'github', 'Bare `kit env push` covers every worker and GitHub')
  if (sel.environments?.length) {
    if (sel.workers) clash('workers', 'env', '--env narrows the GitHub push')
    if (sel.all) clash('all', 'env', 'kit env push --env <name>')
  }
}

/** The `kit env push …` command line for a selection. */
export function pushCommand(sel: PushSelection): string {
  const parts = ['kit', 'env', 'push']
  if (sel.target) parts.push('--target', sel.target)
  if (sel.workers) parts.push('--workers')
  if (sel.github) parts.push('--github')
  for (const e of sel.environments ?? []) parts.push('--env', e)
  if (sel.workerEnv !== undefined) parts.push('--worker-env', sel.workerEnv)
  return parts.join(' ')
}

/** Join the preflights of several selections, so one confirm and one push cover them all. */
export function mergePreflights(list: PushPreflight[]): PushPreflight {
  return {
    plans: list.flatMap((p) => p.plans),
    count: list.reduce((n, p) => n + p.count, 0),
    listFailed: list.flatMap((p) => p.listFailed),
  }
}

/** Pick the destinations, pin the Cloudflare account, list each remote and print the summary. */
export async function preflightPush(
  ctx: PushCtx,
  root: string,
  config: KitConfig,
  values: EnvValues,
  sel: PushSelection,
  /** `strict`: a remote that cannot be listed is a failure even with `--yes` (rotate must not write first). */
  opts: { strict?: boolean } = {},
): Promise<PushPreflight> {
  assertSelection(sel)
  // No flags (or --all): every worker and GitHub (when env.githubSecrets is set).
  // --target: that worker. --github alone: GitHub only. Both: that worker and GitHub.
  // --workers: every worker, GitHub skipped. --env: GitHub, those environments only.
  const only = sel.environments ?? []
  const workerEnv = sel.workerEnv
  const github = sel.github || only.length > 0
  const everything = workerEnv === undefined && (sel.all || (!sel.target && !github && !sel.workers))
  let workerNames = sel.target
    ? [sel.target]
    : everything || sel.workers || workerEnv !== undefined
      ? Object.keys(config.env?.workerSecrets ?? {})
      : []
  if (workerEnv !== undefined) {
    // Never fall through to a Worker's default environment: a target without the env is not pushed.
    const has = (t: string) => config.targets[t]?.envs?.includes(workerEnv) ?? false
    const lacking = workerNames.filter((t) => !has(t))
    if (sel.target && lacking.length) {
      const envs = config.targets[sel.target]?.envs ?? []
      throw new KitError(
        `Target "${sel.target}" has no environment "${workerEnv}"`,
        envs.length ? `Environments of ${sel.target}: ${envs.join(', ')}` : `${sel.target} lists no envs`,
        ExitCode.usage,
      )
    }
    workerNames = workerNames.filter(has)
    if (!workerNames.length) {
      const all = [...new Set(Object.values(config.targets).flatMap((t) => t.envs ?? []))]
      throw new KitError(
        `No worker target in env.workerSecrets has environment "${workerEnv}"`,
        all.length ? `Environments in targets: ${all.join(', ')}` : 'Set envs on the worker targets',
        ExitCode.usage,
      )
    }
    if (!ctx.flags.json) for (const t of lacking) ctx.log.dim(`${t}  skipped (no env "${workerEnv}")`)
  }
  const destinations = workerNames.map((t) => workerDestination(root, config, t, workerEnv))
  if (everything || github) {
    const { scopes } = githubSecretsModel(config)
    if (github && !scopes.length) {
      throw new KitError(
        'No env.githubSecrets configured',
        'Add env.githubSecrets in kit.config.ts',
        ExitCode.usage,
      )
    }
    const configured = scopes.flatMap((s) => (s.environment ? [s.environment] : []))
    const unknown = only.filter((e) => !configured.includes(e))
    if (unknown.length) {
      throw new KitError(
        `No env.githubSecrets.environments.${unknown[0]}`,
        configured.length
          ? `Environments with secrets: ${configured.join(', ')}`
          : 'Add env.githubSecrets.environments in kit.config.ts',
        ExitCode.usage,
      )
    }
    const environments = githubEnvironments(root)
    for (const scope of scopes) {
      if (only.length && !(scope.environment && only.includes(scope.environment))) continue
      destinations.push(githubScopeDestination(root, scope, environments))
    }
  }
  if (!destinations.length) {
    throw new KitError(
      'Nothing to push',
      sel.workers
        ? 'Add env.workerSecrets in kit.config.ts'
        : 'Add env.workerSecrets or env.githubSecrets in kit.config.ts',
      ExitCode.usage,
    )
  }
  // Listing runs wrangler even on --dry-run, so a fresh clone installs first.
  await ensureWrangler(ctx, root, config, workerNames)
  if (workerNames.length) pinCloudflareAccount(root, config)

  const proceedOnListFailure = !opts.strict && ctx.flags.yes
  const plans: PlannedDestination[] = []
  for (const d of destinations) plans.push(await planPush(d, values, { proceedOnListFailure }))
  const count = plans.flatMap((p) =>
    p.items.filter((i) => i.status === 'new' || i.status === 'overwrite' || i.status === 'unknown'),
  ).length
  // A remote kit could not list (bad wrangler or gh auth) is a failure, even if nothing else is left to push.
  const listFailed = plans
    .filter((p) => p.items.some((i) => i.status === 'list-failed'))
    .map((p) => remoteLabel(p))

  if (!ctx.flags.json) {
    let header: string | undefined
    for (const p of plans) {
      // GitHub's scopes share one header; an environment's keys read `environment/KEY`.
      const head = remoteLabelOf(p)
      if (head !== header) ctx.log.info(head)
      header = head
      if (p.listError) ctx.log.warn(`could not list existing secrets on ${remoteLabel(p)}: ${p.listError}`)
      for (const i of p.items)
        ctx.log.dim(
          `  ${keyLabel(p.destination, i.key)}  ${i.status === 'skipped-optional' ? 'skipped (optional, not in .env)' : i.status}`,
        )
    }
    if (listFailed.length && !opts.strict)
      ctx.log.warn('Skipping remotes kit could not list; re-run with --yes to push anyway')
  }
  return { plans, count, listFailed }
}

/** The mutating half: put every planned key, stopping at the first failure. It does not confirm. */
export async function executePreflight(
  ctx: PushCtx,
  pre: PushPreflight,
  values: EnvValues,
): Promise<PushReport> {
  const { plans, listFailed } = pre
  const failListed = () => {
    if (listFailed.length && !ctx.flags.json) {
      ctx.log.error(`could not list secrets on ${listFailed.join(', ')}`)
    }
  }

  if (ctx.flags.dryRun || !pre.count) {
    if (!ctx.flags.json && !pre.count && !listFailed.length) ctx.log.warn('Nothing to push')
    failListed()
    return {
      ok: !listFailed.length,
      dryRun: ctx.flags.dryRun,
      outcomes: plans.flatMap((p) =>
        p.items.map((i) => ({
          destination: p.destination.name,
          ...(p.destination.environment ? { environment: p.destination.environment } : {}),
          ...(p.destination.workerEnv ? { workerEnv: p.destination.workerEnv } : {}),
          key: i.key,
          status: i.status,
        })),
      ),
    }
  }

  const outcomes = await executePush(plans, values, (dest, key) => {
    if (!ctx.flags.json) ctx.log.step(`${key} → ${dest}`)
  })
  const failed = outcomes.find((o) => o.status === 'failed')
  if (failed) {
    if (!ctx.flags.json) {
      const label = failed.environment ? `${failed.environment}/${failed.key}` : failed.key
      ctx.log.error(`push ${label} → ${failed.destination} failed`)
      if (failed.output?.trim()) process.stderr.write(`${failed.output.trim()}\n`)
    }
    return { ok: false, dryRun: ctx.flags.dryRun, outcomes }
  }
  if (!ctx.flags.json) {
    const pushed = outcomes.filter((o) => o.status === 'pushed').length
    ctx.log.success(`pushed ${pushed}, skipped ${outcomes.length - pushed}`)
  }
  failListed()
  return { ok: !listFailed.length, dryRun: ctx.flags.dryRun, outcomes }
}

export async function runPush(
  ctx: PushCtx,
  root: string,
  config: KitConfig,
  values: EnvValues,
  sel: PushSelection,
): Promise<PushReport> {
  const pre = await preflightPush(ctx, root, config, values, sel)
  if (!ctx.flags.dryRun && pre.count) {
    const where = remotes(pre.plans)
    if (!(await confirm(ctx.flags, `Push ${pre.count} secret(s) to ${where}?`))) {
      throw new KitError('Cancelled', undefined, ExitCode.interrupted)
    }
  }
  return executePreflight(ctx, pre, values)
}
