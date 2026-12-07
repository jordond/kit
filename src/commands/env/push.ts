import { defineCommand } from '../../cli/command'
import { workerEnvArg } from '../../lib/env/worker-env-arg'

export default defineCommand({
  description: 'Push secrets to Cloudflare workers (wrangler) and GitHub Actions (gh)',
  group: 'Infra',
  // Worker secrets go through wrangler. `--github` or `--env` alone pushes with gh only.
  remote: (ctx) => {
    const { target, workers, all, github, env } = ctx.args
    if (target || workerEnvArg(ctx.args['worker-env']) !== undefined) return true
    const githubOnly = (github || !!env?.length) && !all && !workers
    return !githubOnly && Object.keys(ctx.config?.env?.workerSecrets ?? {}).length > 0
  },
  args: {
    target: { type: 'string', short: 't', description: 'Only this worker target (env.workerSecrets)' },
    github: { type: 'boolean', description: 'Push env.githubSecrets with gh' },
    env: {
      type: 'string',
      multiple: true,
      description: 'GitHub: only this environment of env.githubSecrets; repeatable',
    },
    all: { type: 'boolean', description: 'Every worker and GitHub; the default, kept for scripts' },
    workers: { type: 'boolean', description: 'Every worker in env.workerSecrets; GitHub skipped' },
    'worker-env': {
      type: 'string',
      description: 'Workers: the wrangler environment (wrangler --env); GitHub skipped',
    },
  },
  examples: [
    'kit env push                    # every worker in env.workerSecrets and env.githubSecrets',
    'kit env push --workers          # every worker, GitHub skipped',
    'kit env push --target edge',
    'kit env push --github           # GitHub Actions secrets only',
    'kit env push --target edge --github',
    'kit env push --env production   # that GitHub environment only',
    'kit env push --target worker --worker-env staging',
    'kit env push --yes              # everything, no prompt (CI)',
    'kit env push --dry-run',
  ].join('\n'),
  async run(ctx) {
    const { requireProject } = await import('../../cli/command')
    const { loadEnv, assertValid } = await import('../../lib/env/load')
    const { assertSelection, runPush } = await import('../../lib/env/push-run')
    const { emitJson } = await import('../../lib/log')
    const { ExitCode } = await import('../../lib/errors')
    const { root, config } = requireProject(ctx)
    const selection = {
      target: ctx.args.target,
      github: ctx.args.github,
      all: ctx.args.all,
      workers: ctx.args.workers,
      environments: ctx.args.env,
      workerEnv: workerEnvArg(ctx.args['worker-env']),
    }
    assertSelection(selection)
    const state = await loadEnv(root, config)
    assertValid(state)

    // What is pushed is what kit reads; say so when Bun or dotenv would read a line differently.
    const { dotenvAmbiguities } = await import('../../lib/dotenv')
    const dotenv = Bun.file(`${root}/.env`)
    if (await dotenv.exists()) {
      for (const w of dotenvAmbiguities(await dotenv.text()))
        ctx.log.warn(`.env:${w.line} ${w.key} ${w.reason}. ${w.hint}`)
    }

    const report = await runPush(ctx, root, config, state.values, selection)
    // Outcomes carry `environment` for a GitHub environment's secret.
    if (ctx.flags.json) emitJson({ dryRun: report.dryRun, ok: report.ok, outcomes: report.outcomes })
    if (!report.ok) process.exitCode = ExitCode.failed
  },
})
