import { defineCommand } from '../cli/command'

export default defineCommand({
  description: 'Print the targets a change affects (runs nothing)',
  group: 'Quality',
  args: {
    base: {
      type: 'string',
      description: 'Ref to compare against (default: origin/<default branch>, then main)',
    },
    staged: {
      type: 'boolean',
      description: 'Only the staged files; a file no target claims selects none',
    },
    'github-output': {
      type: 'boolean',
      description: 'Append affected=<json array> and <target>=true|false to $GITHUB_OUTPUT',
    },
  },
  examples: 'kit affected\nkit affected --base origin/develop --json\nkit affected client --github-output',
  async run(ctx) {
    const { requireProject } = await import('../cli/command')
    const { ExitCode, KitError } = await import('../lib/errors')
    const { affectedTargets, selectTargets, touches } = await import('../lib/targets')
    const { emitJson, log } = await import('../lib/log')
    const { withKitTarget } = await import('../lib/kit-target')
    type AffectedReason = import('../lib/affected').AffectedReason
    const project = requireProject(ctx)
    const { root } = project
    // The repo's own kit code is a target like the verbs see it: it selects, and it is listed.
    const config = withKitTarget(root, project.config)
    const { base, staged } = ctx.args
    const githubOutput = ctx.args['github-output'] === true
    const out = githubOutput ? process.env.GITHUB_OUTPUT : undefined
    if (githubOutput && !out) {
      throw new KitError(
        '--github-output needs GITHUB_OUTPUT, which GitHub Actions sets for each step',
        'Run it in a workflow step, or drop --github-output',
        ExitCode.usage,
      )
    }
    if (staged && base !== undefined) {
      throw new KitError('--base and --staged select differently; pick one', undefined, ExitCode.usage)
    }

    const all = selectTargets(config, ctx.positionals).targets.map(([n]) => n)
    const git = await import('../lib/git')
    let ref: string | null = null
    let files: string[] | undefined
    let hit: string[]
    let reason: AffectedReason | undefined
    let baseSha: string | undefined
    let source: 'git' | 'github-api' = 'git'
    if (staged) {
      const list = await git.stagedFiles(root)
      files = list
      hit = Object.entries(config.targets)
        .filter(([, t]) => touches(root, t, list, config))
        .map(([n]) => n)
    } else {
      const { resolveChanges } = await import('../lib/affected')
      const changed = await resolveChanges(root, config, base)
      if (changed.warn) log.warn(changed.warn)
      if (changed.hint) log.dim(changed.hint)
      ref = changed.base
      baseSha = changed.baseSha
      source = changed.source
      if (changed.reason || !changed.files) {
        hit = all
        reason = changed.reason
      } else {
        files = changed.files
        hit = affectedTargets(root, config, files)
      }
    }
    const hitSet = new Set(hit)
    const affected = all.filter((n) => hitSet.has(n))

    let reasons: Record<string, string[]> | undefined
    if (files && !reason) {
      reasons = {}
      const mine = new Set(affected)
      for (const f of files) {
        // --staged selects by `touches` (an unclaimed file selects none); --affected by `affectedTargets`.
        const picked = staged
          ? Object.entries(config.targets)
              .filter(([, t]) => touches(root, t, [f], config))
              .map(([n]) => n)
          : affectedTargets(root, config, [f])
        for (const n of picked) if (mine.has(n)) (reasons[n] ??= []).push(f)
      }
    }

    if (out) {
      const { appendFileSync } = await import('node:fs')
      const lines = [`affected=${JSON.stringify(affected)}`, ...all.map((n) => `${n}=${hitSet.has(n)}`)]
      appendFileSync(out, `${lines.join('\n')}\n`)
    }
    if (ctx.flags.json) {
      emitJson({
        base: ref,
        baseSha,
        source,
        affected,
        all,
        ...(reasons ? { reasons } : {}),
        ...(reason ? { reason } : {}),
      })
    } else {
      for (const n of affected) console.log(n)
    }
  },
})
