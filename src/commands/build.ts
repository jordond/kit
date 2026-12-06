import { defineCommand } from '../cli/command'
import type { KitConfig } from '../config/schema'
import { ExitCode, KitError } from '../lib/errors'
import { affectedArgs } from './_affected'
import { scopeArgs } from './_scope'

/** The only gradle or kotlin target of the selection (named, else every target); a usage error otherwise. */
function nativeTarget(targets: KitConfig['targets'], positionals: string[]): string {
  const selected = positionals.length ? positionals : Object.keys(targets)
  const native = selected.filter((n) => targets[n]?.kind === 'gradle' || targets[n]?.kind === 'kotlin')
  if (native.length !== 1) {
    throw new KitError(
      'A release build is for one gradle or kotlin target',
      native.length
        ? `Name one of ${native.join(', ')}, e.g. \`kit build ${native[0]} --release\``
        : 'Name it, e.g. `kit build client --release`',
      ExitCode.usage,
    )
  }
  return native[0]!
}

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
    const { unsignedSimulatorEnv, wantsUnsignedSimulator } = await import('../lib/ios-unsigned')
    if (ctx.args.release && ctx.args.apk) {
      throw new KitError('--release and --apk build different artifacts; pick one', undefined, ExitCode.usage)
    }
    const release = ctx.args.release ? 'aab' : ctx.args.apk ? 'apk' : undefined
    // `--release` builds the one native target in the selection; the rest get their plain build.
    const releaseTarget = release ? nativeTarget(ctx.config?.targets ?? {}, ctx.positionals) : undefined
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
      // CI compiling for an iOS simulator needs no signature: see `wantsUnsignedSimulator`.
      kotlinEnv: wantsUnsignedSimulator(scope.plan?.platforms) ? () => unsignedSimulatorEnv() : undefined,
    })
    if (release && !ctx.flags.dryRun && !ctx.flags.json && !process.exitCode) {
      const { requireProject } = await import('../cli/command')
      const { copyReleaseArtifact, gradleReleaseArtifact } = await import('../lib/release-artifact')
      const { root, config } = requireProject(ctx)
      const t = releaseTarget ? config.targets[releaseTarget] : undefined
      const path = t?.kind === 'gradle' ? gradleReleaseArtifact(root, config, release) : undefined
      if (path) ctx.log.info(`release artifact: ${path}`)
      // `release.android.artifact`: a named copy, since Gradle writes the same file name every build.
      const copy = path ? copyReleaseArtifact(root, config, path, release) : undefined
      if (copy) ctx.log.info(`release artifact copy: ${copy}`)
    }
  },
})
