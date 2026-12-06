import { defineCommand } from '../cli/command'
import { affectedArgs } from './_affected'
import { scopeArgs } from './_scope'

export default defineCommand({
  description: 'Build every target',
  group: 'Develop',
  args: {
    ...affectedArgs,
    ...scopeArgs,
    release: { type: 'boolean', description: 'Gradle or Kotlin toolchain: the signed release bundle (AAB)' },
    apk: { type: 'boolean', description: 'Gradle: the signed release APK' },
  },
  examples: 'kit build\nkit build api admin\nkit build -m core -p jvm\nkit build client --release',
  async run(ctx) {
    const { runVerb } = await import('./_verb')
    const { ExitCode, KitError } = await import('../lib/errors')
    if (ctx.args.release && ctx.args.apk) {
      throw new KitError('--release and --apk build different artifacts; pick one', undefined, ExitCode.usage)
    }
    const release = ctx.args.release ? 'aab' : ctx.args.apk ? 'apk' : undefined
    if (release) {
      const name = ctx.positionals[0]
      const t = name ? ctx.config?.targets[name] : undefined
      if (ctx.positionals.length !== 1 || (t?.kind !== 'gradle' && t?.kind !== 'kotlin')) {
        throw new KitError(
          'A release build is for one gradle or kotlin target',
          'Name it, e.g. `kit build client --release`',
          ExitCode.usage,
        )
      }
    }
    const { resolveScope } = await import('./_scope')
    const scope = await resolveScope(ctx)
    if (release && scope.targets) {
      throw new KitError(
        '--release and --apk build release.android.module; --module and --platform do not apply',
        undefined,
        ExitCode.usage,
      )
    }
    if (!release && !ctx.flags.dryRun) {
      const { requireProject } = await import('../cli/command')
      const { invalidateStaleApk } = await import('../lib/toolchain')
      const { log } = await import('../lib/log')
      const { root, config } = requireProject(ctx)
      invalidateStaleApk(root, config, log)
    }
    await runVerb(ctx, {
      name: 'build',
      verbs: ['build'],
      targets: scope.targets,
      plan: { release, ...scope.plan },
    })
    if (release && !ctx.flags.dryRun && !ctx.flags.json && !process.exitCode) {
      const { requireProject } = await import('../cli/command')
      const { gradleReleaseArtifact } = await import('../lib/release-artifact')
      const { root, config } = requireProject(ctx)
      const t = config.targets[ctx.positionals[0]!]
      const path = t?.kind === 'gradle' ? gradleReleaseArtifact(root, config, release) : undefined
      if (path) ctx.log.info(`release artifact: ${path}`)
    }
  },
})
