import { join } from 'node:path'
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
    apk: {
      type: 'boolean',
      description: 'Gradle or Kotlin toolchain: the signed release APK, built locally, no upload',
    },
  },
  examples:
    'kit build\nkit build api admin\nkit build -m core -p jvm\nkit build client --release\nkit build client --apk',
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
    if (release !== 'aab' && !ctx.flags.dryRun) {
      const { requireProject } = await import('../cli/command')
      const { invalidateStaleApk } = await import('../lib/toolchain')
      const { log } = await import('../lib/log')
      const { root, config } = requireProject(ctx)
      invalidateStaleApk(root, config, log)
    }
    if (!release) {
      await runVerb(ctx, {
        name: 'build',
        verbs: ['build'],
        targets: scope.targets,
        plan: scope.plan,
        // CI compiling for an iOS simulator needs no signature: see `wantsUnsignedSimulator`.
        kotlinEnv: wantsUnsignedSimulator(scope.plan?.platforms) ? () => unsignedSimulatorEnv() : undefined,
      })
      return
    }
    const { requireProject } = await import('../cli/command')
    const { root, config } = requireProject(ctx)
    const { copyReleaseArtifact, gradleReleaseArtifact } = await import('../lib/release-artifact')
    const { signToolchainApk, toolchainApk } = await import('../lib/release/local-apk')
    const { toolchainRoot } = await import('../lib/toolchain')
    const kind = releaseTarget ? config.targets[releaseTarget]?.kind : undefined
    const signs = release === 'apk' && kind === 'kotlin'
    if (signs && ctx.flags.dryRun && !ctx.flags.json) {
      ctx.log.dim(
        'signs with ANDROID_KEYSTORE_*: module.yaml signing is set for the build and restored after',
      )
    }
    /** Where the release artifact is, repo-relative; runs once per invocation (the Gradle copy is made here). */
    let found: { artifact?: string; artifactCopy?: string } | undefined
    const artifacts = (): { artifact?: string; artifactCopy?: string } => {
      if (found) return found
      let out: { artifact?: string; artifactCopy?: string } = {}
      if (kind === 'kotlin') {
        if (release === 'apk') {
          const artifact = toolchainApk(root, config)
          if (!artifact) {
            throw new KitError(
              `The build succeeded but left no .apk in ${join(toolchainRoot(root, config), 'build', 'tasks')}`,
            )
          }
          out = { artifact }
        }
      } else {
        const artifact = gradleReleaseArtifact(root, config, release)
        const artifactCopy = artifact ? copyReleaseArtifact(root, config, artifact, release) : undefined
        out = { ...(artifact ? { artifact } : {}), ...(artifactCopy ? { artifactCopy } : {}) }
      }
      if (release === 'apk' && out.artifact?.endsWith('-unsigned.apk')) {
        throw new KitError(
          `The release APK is unsigned: ${out.artifact}`,
          'Apply dev.jordond.kit.release to the app module (kit release setup android adds it) so the build signs from ANDROID_KEYSTORE_*',
          ExitCode.precondition,
        )
      }
      return (found = out)
    }
    // Secrets are checked before module.yaml is touched; the restore runs on every exit path.
    const restore = signs && !ctx.flags.dryRun ? signToolchainApk(root, config) : undefined
    try {
      await runVerb(ctx, {
        name: 'build',
        verbs: ['build'],
        targets: scope.targets,
        plan: { release, ...scope.plan },
        kotlinEnv: wantsUnsignedSimulator(scope.plan?.platforms) ? () => unsignedSimulatorEnv() : undefined,
        json: artifacts,
      })
      if (!ctx.flags.dryRun && !ctx.flags.json && !process.exitCode) {
        const { artifact, artifactCopy } = artifacts()
        if (artifact) ctx.log.info(`release artifact: ${artifact}`)
        if (artifactCopy) ctx.log.info(`release artifact copy: ${artifactCopy}`)
      }
    } finally {
      restore?.()
    }
  },
})
