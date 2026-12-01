import { defineCommand } from '../../../cli/command'

export default defineCommand({
  description:
    'Upload the store listing text, to one platform or (with none named) both; --all adds the screenshots. Never a binary or a review',
  group: 'Release',
  args: {
    all: {
      type: 'boolean',
      description: 'Push the text and the screenshots (the same as --screenshots)',
    },
    screenshots: {
      type: 'boolean',
      description: 'Also replace the screenshots (Play: and the feature graphic and icon)',
    },
    'only-screenshots': {
      type: 'boolean',
      description: 'Replace the screenshots and leave the listing text as the store has it',
    },
  },
  examples:
    'kit release metadata push\nkit release metadata push --all\nkit release metadata push ios\nkit release metadata push android --screenshots\nkit release metadata push ios --only-screenshots\nkit release metadata push --all --dry-run\nkit release metadata push android --yes',
  async run(ctx) {
    const { requireProject } = await import('../../../cli/command')
    const { ExitCode, KitError } = await import('../../../lib/errors')
    const { metadataPlatform, pushMetadata } = await import('../../../lib/release/metadata')
    requireProject(ctx)
    const all = ctx.args.all === true
    const onlyScreenshots = ctx.args['only-screenshots'] === true
    if (all && onlyScreenshots) {
      throw new KitError(
        '--all pushes the text and the screenshots; --only-screenshots leaves the text out',
        'Pass one of them',
        ExitCode.usage,
      )
    }
    // No platform: every platform with release.<platform>.metadata.
    const named = ctx.positionals[0]
    await pushMetadata(ctx, {
      platform: named === undefined ? undefined : metadataPlatform('push', named),
      screenshots: all || ctx.args.screenshots === true,
      onlyScreenshots,
      ...(all ? { flag: '--all' } : {}),
    })
  },
})
