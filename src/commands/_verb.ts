import { relative } from 'node:path'
import pc from 'picocolors'
import { type KitContext, requireProject } from '../cli/command'
import type { KitConfig, Verb } from '../config/schema'
import { ExitCode, KitError } from '../lib/errors'
import type { Skipped } from '../lib/gradle-tests'
import { emitJson, log } from '../lib/log'
import { commandStep, printTimings, runSteps, type StepGroup, summarize } from '../lib/steps'
import {
  affectedTargets,
  BEFORE,
  INSTALL,
  type PlannedGroup,
  type PlanOptions,
  planVerbs,
  selectTargets,
} from '../lib/targets'

/** A command's context whatever its flags: a repeatable flag's values are not `KitContext<Args>`. */
export type VerbContext = Omit<KitContext, 'args'> & { args: object }

export interface VerbRun {
  /** Name shown in the summary (`check`, `lint --fix`). */
  name: string
  verbs: Verb[]
  /** Target names to run instead of the positionals (`--module` narrows to the native targets). */
  targets?: string[]
  plan?: Omit<PlanOptions, 'targets' | 'extra' | 'affected'>
  /** Environment for the commands of `kotlin` targets only, applied to a real run (not `--dry-run`). */
  kotlinEnv?: () => Record<string, string> | undefined
  /** Shown under a failure. */
  hint?: string
}

/** What `--affected` resolved to. */
interface Affected {
  /** The ref compared against; null when none was found and every target runs. */
  base: string | null
  /** Changed files; undefined when the base was not found. */
  files?: string[]
  /** Affected targets among the selected ones, in config order. */
  targets: string[]
  /** Why every selected target runs although no changed file picked it. */
  reason?: 'base-not-found' | 'head-is-base'
}

/** `--affected [--base <ref>]`: the changed files and the targets they select. Undefined without the flag. */
async function resolveAffected(
  ctx: VerbContext,
  root: string,
  config: KitConfig,
  verbs: Verb[],
  names: string[],
): Promise<Affected | undefined> {
  const args = ctx.args as { affected?: boolean; base?: string; staged?: boolean }
  if (!args.affected) {
    if (args.base !== undefined) throw new KitError('--base needs --affected', undefined, ExitCode.usage)
    return undefined
  }
  if (args.staged) {
    throw new KitError(
      '--affected and --staged select targets differently; pick one',
      '--staged: what is in the index. --affected: everything changed since the base',
      ExitCode.usage,
    )
  }
  const selected = selectTargets(config, names, verbs.includes('lint')).targets.map(([n]) => n)
  const { changedFiles } = await import('../lib/git')
  const changed = await changedFiles(root, args.base).catch(() => undefined)
  if (!changed) {
    // Never silently run nothing: without a base, everything counts as changed.
    log.warn(
      `--affected: ${args.base ? `base "${args.base}"` : 'no base (origin/HEAD, origin/main, main)'} not found; running every target`,
    )
    return { base: null, targets: selected, reason: 'base-not-found' }
  }
  if (!args.base && changed.headIsBase && !changed.files.length) {
    // On the base itself (a push build of the default branch): there is nothing to compare, not nothing to do.
    log.warn(
      `--affected: HEAD is the base (${changed.base}) and nothing is uncommitted; running every target`,
    )
    log.dim('  › For push builds pass --base HEAD~1, or the previous release tag')
    return { base: changed.base, targets: selected, reason: 'head-is-base' }
  }
  const hit = new Set(affectedTargets(root, config, changed.files))
  return { base: changed.base, files: changed.files, targets: selected.filter((n) => hit.has(n)) }
}

/** Shared body of lint/format/typecheck/check/test/build: plan, run as a tree, summarize, exit code. */
export async function runVerb(ctx: VerbContext, v: VerbRun): Promise<void> {
  const project = requireProject(ctx)
  const { root } = project
  const { KIT_TARGET, isKitTarget, kitToolsInstall, missingKitTools, withKitTarget } =
    await import('../lib/kit-target')
  // The repo's own kit code (`.kit/commands`, preflights, tests) is a target without being declared.
  const config = withKitTarget(root, project.config)
  if (config.cloudflare?.accountId) {
    // Verbs mostly don't touch wrangler: a missing account id is a warning here, fatal in deploy.
    try {
      ;(await import('../lib/cloudflare')).pinCloudflareAccount(root, config)
    } catch (e) {
      if (!(e instanceof KitError)) throw e
      log.warn(`${e.message}; CLOUDFLARE_ACCOUNT_ID not pinned`)
    }
  }
  const started = performance.now()
  const names = v.targets ?? ctx.positionals
  const kitTarget = config.targets[KIT_TARGET]
  if (names.includes(KIT_TARGET) && kitTarget && isKitTarget(kitTarget) && !ctx.flags.json) {
    // Named, so say why a verb has nothing to run: unnamed runs leave that to `kit doctor`.
    const missing = missingKitTools(root, config)
    if (missing.length) {
      log.warn(`${KIT_TARGET}: ${missing.join(' and ')} not installed; the verbs that need them are skipped`)
      log.dim(`  › ${kitToolsInstall(root, missing)}`)
    }
  }
  const affected = await resolveAffected(ctx, root, config, v.verbs, names)
  /** `affected` and `base` in every `--json` document of an `--affected` run. */
  const selection = affected
    ? {
        affected: affected.targets,
        base: affected.base,
        ...(affected.reason ? { reason: affected.reason } : {}),
      }
    : {}
  const skipped: Skipped[] = []
  const groups = planVerbs(root, config, v.verbs, {
    ...v.plan,
    skipped,
    targets: names,
    extra: ctx.rest,
    affected: affected?.files,
    yes: !!ctx.flags.yes,
  })
  // Tasks the host cannot run are left out, never silently.
  if (!ctx.flags.json && !ctx.flags.quiet) {
    for (const s of skipped) log.dim(`${s.target}: skipped ${s.tasks.join(', ')} (${s.reason})`)
  }
  const unchanged = affected?.files?.length === 0
  if (affected && !unchanged && !ctx.flags.json && !ctx.flags.quiet) {
    log.step(
      `affected: ${affected.targets.join(', ') || 'no target'}${affected.base ? ` (base ${affected.base})` : ''}`,
    )
  }

  if (ctx.flags.dryRun) {
    if (unchanged && !ctx.flags.json) log.info(`${v.name}: nothing affected since ${affected?.base}`)
    else printPlan(root, groups, ctx, { ...selection, ...(skipped.length ? { skipped } : {}) })
    return
  }
  if (!groups.length) {
    if (ctx.flags.json)
      emitJson({ verb: v.name, ok: true, steps: [], ...selection, ...(skipped.length ? { skipped } : {}) })
    else if (unchanged) log.info(`${v.name}: nothing affected since ${affected?.base}`)
    else log.warn(`Nothing to ${v.name}${names.length ? ` for ${names.join(', ')}` : ''}`)
    return
  }

  const kotlinEnv = v.kotlinEnv?.()
  const items: StepGroup[] = groups.map((g) => ({
    title: g.title,
    steps: g.commands.map((c) =>
      commandStep(c.title, c.cmd, {
        cwd: c.cwd,
        env: kotlinEnv && config.targets[g.title]?.kind === 'kotlin' ? { ...kotlinEnv, ...c.env } : c.env,
        mute: joinMute(c.mute, ctx.mute),
      }),
    ),
  }))
  // A failed install or `before` group stops the run: the targets behind it need what it set up.
  const gated = (g: StepGroup) => g.title === INSTALL || g.title === BEFORE
  const gate = await runSteps(items.filter(gated), ctx.flags, { bail: true })
  const results = gate.every((r) => r.ok)
    ? [
        ...gate,
        ...(await runSteps(
          items.filter((g) => !gated(g)),
          ctx.flags,
          { bail: ctx.flags.bail },
        )),
      ]
    : gate
  const code = ctx.flags.json
    ? results.every((r) => r.ok)
      ? 0
      : 1
    : summarize(v.name, results, started, v.hint)
  if (!ctx.flags.json && code !== ExitCode.interrupted) printTimings(results, ctx.flags)
  if (ctx.flags.json) {
    emitJson({
      verb: v.name,
      ok: code === 0,
      ms: Math.round(performance.now() - started),
      ...selection,
      ...(skipped.length ? { skipped } : {}),
      steps: results.map((r) => ({
        target: r.group,
        title: r.title,
        ok: r.ok,
        ms: Math.round(r.ms),
        ...(r.ok ? {} : { error: r.error, output: tail(r.output) }),
      })),
    })
  }
  if (code) process.exitCode = code
}

/** Both mutes at once: a line either drops goes. */
const joinMute = (a?: RegExp, b?: RegExp): RegExp | undefined =>
  a && b ? new RegExp(`(?:${a.source})|(?:${b.source})`) : (a ?? b)

const tail = (s: string | undefined, n = 50) => s?.split('\n').slice(-n).join('\n')

function printPlan(root: string, groups: PlannedGroup[], ctx: VerbContext, selection: object): void {
  if (ctx.flags.json) {
    emitJson({
      ...selection,
      plan: groups.map((g) => ({
        target: g.title,
        commands: g.commands.map((c) => ({ cmd: c.cmd, cwd: relative(root, c.cwd) || '.' })),
      })),
    })
    return
  }
  for (const g of groups) {
    process.stderr.write(`${pc.bold(g.title)}\n`)
    for (const c of g.commands) {
      process.stderr.write(`  ${pc.dim(`${relative(root, c.cwd) || '.'} $`)} ${display(c.cmd)}\n`)
    }
  }
}

/** `sh -c <string>` shows as the string. */
const display = (cmd: string[]) =>
  cmd[0] === 'sh' && cmd[1] === '-c'
    ? cmd
        .slice(2)
        .filter((_a, i) => i !== 1)
        .join(' ')
    : cmd.join(' ')

/** One target for `dev` and `deploy`. */
export function singleTarget(ctx: KitContext, verb: string): string {
  const [name, ...more] = ctx.positionals
  if (!name || more.length) {
    const { config } = requireProject(ctx)
    throw new KitError(
      `kit ${verb} takes one target`,
      `Targets: ${Object.keys(config.targets).join(', ')}`,
      ExitCode.usage,
    )
  }
  return name
}
