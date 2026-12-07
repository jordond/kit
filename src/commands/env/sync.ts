import { defineCommand } from '../../cli/command'

export default defineCommand({
  description:
    'Render env outputs (.dev.vars, .properties, secret files) from .env; name paths to render only those',
  group: 'Infra',
  examples:
    'kit env sync\nkit env sync --dry-run\nkit env sync --json\nkit env sync apps/android/google-services.json',
  async run(ctx) {
    const { requireProject } = await import('../../cli/command')
    const { loadEnv, assertValid } = await import('../../lib/env/load')
    const { outputs, outputKeys, writeOutputs } = await import('../../lib/env/render')
    const { formatIssues } = await import('../../lib/env/schema')
    const { ExitCode, KitError } = await import('../../lib/errors')
    const { emitJson } = await import('../../lib/log')
    const { root, config } = requireProject(ctx)
    const state = await loadEnv(root, config)
    let list = outputs(config, state.schema)
    const named = ctx.positionals
    if (named.length) {
      const known = list.map((o) => o.path)
      const unknown = named.filter((p) => !known.includes(p))
      if (unknown.length) {
        throw new KitError(
          `No env.outputs for ${unknown.map((p) => `"${p}"`).join(', ')}`,
          known.length ? `Outputs: ${known.join(', ')}` : 'Add env.outputs in kit.config.ts',
          ExitCode.usage,
        )
      }
      list = list.filter((o) => named.includes(o.path))
      // Only the keys these outputs read must be valid: another output's secret may be absent (CI).
      const keys = new Set(list.flatMap(outputKeys))
      // `(root)` issues (an object-level refine) concern the whole `.env`: always kept.
      const issues = state.issues.filter((i) => keys.has(i.key) || i.key === '(root)')
      if (issues.length) {
        throw new KitError(formatIssues(issues), 'Fix .env, or run `kit env init`', ExitCode.config)
      }
    } else assertValid(state)
    const results = writeOutputs(root, list, state.values, ctx.flags.dryRun)

    if (ctx.flags.json) {
      emitJson({ dryRun: ctx.flags.dryRun, outputs: results })
      return
    }
    if (!results.length) {
      ctx.log.warn('No env.outputs configured')
      return
    }
    const verb = ctx.flags.dryRun ? 'would write' : 'wrote'
    for (const r of results) {
      if (r.skipped) {
        const key = list.find((o) => o.path === r.path)?.base64
        ctx.log.dim(`  ${r.path} skipped (${key} has no value)`)
        continue
      }
      if (!r.changed) {
        ctx.log.dim(`  ${r.path} up to date`)
        continue
      }
      const keys = [
        ...r.added.map((k) => `+${k}`),
        ...r.updated.map((k) => `~${k}`),
        ...r.removed.map((k) => `-${k}`),
      ]
      ctx.log.success(`${verb} ${r.path}${keys.length ? `  ${keys.join(' ')}` : ''}`)
    }
  },
})
