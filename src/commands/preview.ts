import { defineCommand } from '../cli/command'

export default defineCommand({
  description:
    "Render an app target's Compose previews to images, with no device; for a web target, serve its production build (its `preview` script). Not `kit deploy --preview`, the Cloudflare preview deploy",
  group: 'Develop',
  examples: [
    'kit preview client HistoryScreen.kt --tree   # the previews of one file, with a text tree of each',
    'kit preview client paywall                   # every preview with "paywall" in its name',
    'kit preview client --changed                 # previews in the files this branch changed',
    'kit preview client --list',
    'kit preview client --out before              # then, after an edit:',
    'kit preview client --compare before          # only the images that differ',
    "kit preview web                 # runs the target's `preview` package script",
    'kit preview web -- --port 4173  # extra args reach the script',
    'kit preview web --dry-run',
    '# Cloudflare preview deploy of a Worker, a different thing: kit deploy api --preview',
  ].join('\n'),
  args: {
    list: { type: 'boolean', description: 'Compose: print the preview names and render nothing' },
    changed: { type: 'boolean', description: 'Compose: only previews declared in files this branch changed' },
    tree: { type: 'boolean', description: 'Compose: write each component tree as text beside its image' },
    image: { type: 'boolean', default: true, description: 'Compose: write the images' },
    out: {
      type: 'string',
      description: 'Compose: directory to render into, emptied first (default: build/kit-preview/images)',
    },
    compare: {
      type: 'string',
      description: 'Compose: report the images that differ from this earlier --out',
    },
  },
  async run(ctx) {
    const { relative } = await import('node:path')
    const { requireProject } = await import('../cli/command')
    const { installGroup } = await import('../lib/targets')
    const { composeTarget, previewCommand } = await import('../lib/preview')
    const { run, runInteractive, runToStderr } = await import('../lib/proc')
    const { emitJson } = await import('../lib/log')
    const { ExitCode, KitError } = await import('../lib/errors')
    const { root, config } = requireProject(ctx)

    const { list, changed, tree, image, out, compare } = ctx.args
    const compose = composeTarget(config, ctx.positionals)
    if (compose) {
      const { runComposePreview } = await import('./_compose-preview')
      await runComposePreview(ctx, compose.name, compose.filters, {
        list,
        changed,
        tree,
        image,
        out,
        compare,
      })
      return
    }
    if (list || changed || tree || image === false || out !== undefined || compare !== undefined) {
      throw new KitError(
        '--list, --changed, --tree, --no-image, --out and --compare are for a gradle or kotlin target',
        'kit preview <web target> runs its preview script; give that its own flags after --',
        ExitCode.usage,
      )
    }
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
