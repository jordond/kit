import { defineCommand } from '../../cli/command'
import { acceptArgs } from '../../lib/accept/gh'

export default defineCommand({
  description:
    'CI only: commit a CI artifact to the PR branch as a GitHub App, after the comment box is ticked',
  group: 'Quality',
  examples:
    'kit accept apply --name codegen --dir src/generated --pr 12 --comment 987654 --actor octocat\nkit accept apply --name licences --dir licences --replace --pr 12 --comment 987654 --actor octocat --dry-run',
  args: {
    ...acceptArgs,
    pr: { type: 'number', required: true, description: 'The pull request number' },
    comment: { type: 'number', required: true, description: 'The id of the comment whose box was ticked' },
    actor: { type: 'string', required: true, description: 'Who ticked it; must have write access' },
  },
  async run(ctx) {
    const { acceptOptions, acceptEnv } = await import('../../lib/accept/gh')
    const { acceptApply } = await import('../../lib/accept/apply-flow')
    const { isolateEnv } = await import('../../lib/accept/token')
    const { emitJson } = await import('../../lib/log')
    // Read the secrets once and take them out of the environment before any child is spawned.
    const secrets = {
      appId: process.env.CI_APP_ID,
      privateKeyBase64: process.env.CI_APP_PRIVATE_KEY_BASE64,
    }
    const env = acceptEnv()
    isolateEnv(env.token)
    const result = await acceptApply(ctx, acceptOptions(ctx.args), env, {
      pr: ctx.args.pr ?? 0,
      comment: ctx.args.comment ?? 0,
      actor: ctx.args.actor ?? '',
      secrets,
    })
    if (ctx.flags.json) emitJson(result)
  },
})
