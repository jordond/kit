import { defineCommand } from '../../cli/command'

export default defineCommand({
  description: 'Build and upload Android and iOS to a track, with one confirmation',
  group: 'Release',
  args: {
    track: {
      type: 'enum',
      short: 't',
      choices: ['internal', 'alpha', 'beta', 'prod'],
      required: true,
      description: 'The track of both: see `kit release ios` and `kit release android`',
    },
    notes: {
      type: 'string',
      description: "Release notes for both (default: commits since each platform's last tag); prod: required",
    },
    since: {
      type: 'string',
      description:
        'Default notes list commits after this tag or ref instead of the last <platform>/v* tag (a first release after other tags)',
    },
    build: { type: 'number', description: 'iOS build number (default: max in App Store Connect + 1)' },
    code: { type: 'number', description: 'Android version code (default: max across Play tracks + 1)' },
    rollout: {
      type: 'number',
      description:
        'Android prod staged-rollout fraction, 0 < r <= 1 (default release.android.prodRollout or 0.1)',
    },
    draft: { type: 'boolean', description: 'Android: upload as a draft release' },
    listing: { type: 'boolean', description: 'prod: also send the store listing of each platform' },
    skip: { type: 'string', description: 'Skip release.preflight checks by skipFlag (comma-separated)' },
  },
  examples:
    'kit release mobile --track prod --notes "Bug fixes and performance improvements."\nkit release mobile --track internal\nkit release mobile --track beta --yes --dry-run',
  async run(ctx) {
    const { requireProject } = await import('../../cli/command')
    const { releaseBoth } = await import('../../lib/release/mobile')
    requireProject(ctx)
    await releaseBoth(ctx, {
      track: ctx.args.track,
      notes: ctx.args.notes,
      since: ctx.args.since,
      build: ctx.args.build,
      code: ctx.args.code,
      rollout: ctx.args.rollout,
      draft: ctx.args.draft,
      listing: ctx.args.listing,
      skip: (ctx.args.skip ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    })
  },
})
