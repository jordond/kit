import { defineCommand } from '../../cli/command'

/** `kit release build-values`: write the manifest the build generates `BuildValues` from. */
export default defineCommand({
  description: 'Write .kit/build-values.properties, which the build generates Kotlin constants from',
  group: 'Release',
  args: {
    check: { type: 'boolean', description: 'Write nothing; fail when the file is missing or out of date' },
  },
  examples: 'kit release build-values\nkit release build-values --check',
  async run(ctx) {
    const { requireProject } = await import('../../cli/command')
    const { ExitCode, KitError } = await import('../../lib/errors')
    const { emitJson } = await import('../../lib/log')
    const { MANIFEST, manifestState, writeManifest } = await import('../../lib/release/build-constants')
    const { root, config } = requireProject(ctx)
    if (!config.release?.buildConstants) {
      throw new KitError(
        'release.buildConstants is not set',
        "Set release.buildConstants: { package: 'com.example.app' } in kit.config.ts",
        ExitCode.config,
      )
    }
    const state = manifestState(root, config)
    if (ctx.args.check && state !== 'current') {
      throw new KitError(`${MANIFEST} is ${state}`, 'Run `kit release build-values`', ExitCode.precondition)
    }
    const write = state !== 'current' && !ctx.flags.dryRun
    if (write) writeManifest(root, config)
    if (ctx.flags.json) emitJson({ file: MANIFEST, state, written: write })
    else if (write) ctx.log.success(`wrote ${MANIFEST}`)
    else ctx.log.info(state === 'current' ? `${MANIFEST} is up to date` : `would write ${MANIFEST}`)
  },
})
