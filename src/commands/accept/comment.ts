import { defineCommand } from '../../cli/command'
import { acceptArgs } from '../../lib/accept/gh'

export default defineCommand({
  description:
    'CI only: comment on the PR with the files a CI artifact would change, with a tick-box to accept',
  group: 'Quality',
  examples:
    'kit accept comment --name codegen --dir src/generated --run 123456 --sha <head sha>\nkit accept comment --name licences --dir licences --replace --run 123456 --sha <head sha> --dry-run',
  args: {
    ...acceptArgs,
    run: { type: 'string', required: true, description: 'The workflow run whose artifact to show' },
    sha: {
      type: 'string',
      required: true,
      description: 'The run head sha: the PR whose head it is gets the comment',
    },
  },
  async run(ctx) {
    const { acceptOptions, acceptEnv } = await import('../../lib/accept/gh')
    const { acceptComment } = await import('../../lib/accept/comment-flow')
    const { isolateEnv } = await import('../../lib/accept/token')
    const { emitJson } = await import('../../lib/log')
    const env = acceptEnv()
    isolateEnv(env.token)
    const result = await acceptComment(ctx, acceptOptions(ctx.args), env, {
      run: ctx.args.run ?? '',
      sha: ctx.args.sha ?? '',
    })
    if (ctx.flags.json) emitJson(result)
  },
})
