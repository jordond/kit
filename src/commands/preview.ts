import { defineCommand } from '../cli/command'

export default defineCommand({
  description:
    "Serve one target's production build locally (its `preview` script). Not `kit deploy --preview`, the Cloudflare preview deploy",
  group: 'Develop',
  examples: [
    "kit preview web                 # runs the target's `preview` package script",
    'kit preview web -- --port 4173  # extra args reach the script',
    'kit preview web --dry-run',
    '# Cloudflare preview deploy of a Worker, a different thing: kit deploy api --preview',
  ].join('\n'),
  async run(ctx) {
    const { relative } = await import('node:path')
    const { requireProject } = await import('../cli/command')
    const { installGroup } = await import('../lib/targets')
    const { previewCommand } = await import('../lib/preview')
    const { run, runInteractive, runToStderr } = await import('../lib/proc')
    const { emitJson } = await import('../lib/log')
    const { ExitCode, KitError } = await import('../lib/errors')
    const { root, config } = requireProject(ctx)

    const { name, command } = previewCommand(root, config, ctx.positionals, ctx.rest)
    // A fresh clone: install what the server needs first, like `kit dev`.
    const install = installGroup(root, config, [name])
    const where = (cwd: string) => relative(root, cwd) || '.'
    if (ctx.flags.dryRun) {
      const plan = [...(install?.commands ?? []), command]
      if (ctx.flags.json) {
        emitJson({ dryRun: true, plan: plan.map((c) => ({ cmd: c.cmd, cwd: where(c.cwd) })) })
      } else {
        for (const c of plan) ctx.log.step(`${name}  ${where(c.cwd)} $ ${c.cmd.join(' ')}`)
      }
      return
    }
    for (const c of install?.commands ?? []) {
      ctx.log.step(c.title)
      const code = await (ctx.flags.json ? runToStderr : run)(c.cmd, { cwd: c.cwd })
      if (code !== 0) throw new KitError(`${c.title} failed (exit ${code})`, undefined, ExitCode.precondition)
    }
    const code = await runInteractive(command.cmd, { cwd: command.cwd })
    if (code !== 0) process.exitCode = ExitCode.failed
  },
})
