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
    let reason: 'base-not-found' | 'head-is-base' | undefined
    if (staged) {
      const list = await git.stagedFiles(root)
      files = list
      hit = Object.entries(config.targets)
        .filter(([, t]) => touches(root, t, list))
        .map(([n]) => n)
    } else {
      const changed = await git.changedFiles(root, base).catch(() => undefined)
      if (!changed) {
        // Same as --affected: never silently report nothing; without a base everything counts as changed.
        log.warn(
          `${base ? `base "${base}"` : 'no base (origin/HEAD, origin/main, main)'} not found; reporting every target`,
        )
        if (await git.isShallow(root).catch(() => false)) {
          log.dim('  › Shallow clone: fetch the base (fetch-depth: 0, or git fetch --unshallow)')
        }
        hit = all
        reason = 'base-not-found'
      } else {
        ref = changed.base
        files = changed.files
        hit = affectedTargets(root, config, files)
        if (!base && changed.headIsBase && !files.length) {
          log.warn(`HEAD is the base (${changed.base}) and nothing is uncommitted; reporting every target`)
          log.dim('  › For push builds pass --base HEAD~1, or the previous release tag')
          hit = all
          reason = 'head-is-base'
        }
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
              .filter(([, t]) => touches(root, t, [f]))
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
      emitJson({ base: ref, affected, all, ...(reasons ? { reasons } : {}), ...(reason ? { reason } : {}) })
    } else {
      for (const n of affected) console.log(n)
    }
  },
})
