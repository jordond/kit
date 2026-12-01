import { defineCommand } from '../../cli/command'
import { iapArgs } from './_args'

export default defineCommand({
  description:
    'Create and update in-app products and subscriptions in every store from the product file; deletes nothing but a review screenshot under --replace-screenshots',
  group: 'Release',
  args: {
    ...iapArgs,
    'allow-price-change': {
      type: 'boolean',
      description: 'Apply a changed subscription price to new subscribers (existing subscribers keep theirs)',
    },
    'replace-screenshots': {
      type: 'boolean',
      description:
        'App Store Connect: delete a review screenshot that differs from the local file and upload the file; asks for "prod", which --yes does not skip',
    },
  },
  examples:
    'kit iap sync --dry-run\nkit iap sync\nkit iap sync --store play --yes\nkit iap sync --product membership_card --json --yes\nkit iap sync --replace-screenshots --dry-run\nkit iap sync --store apple --replace-screenshots',
  async run(ctx) {
    const { runIap } = await import('../../lib/iap/sync')
    await runIap(ctx, {
      mode: 'sync',
      stores: ctx.args.store ?? [],
      products: ctx.args.product ?? [],
      allowPriceChange: ctx.args['allow-price-change'] ?? false,
      replaceScreenshots: ctx.args['replace-screenshots'] ?? false,
    })
  },
})
