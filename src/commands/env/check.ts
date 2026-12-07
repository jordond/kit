import { defineCommand } from '../../cli/command'
import { workerEnvArg } from '../../lib/env/worker-env-arg'

export default defineCommand({
  description: 'Validate .env, check outputs for drift, and check GitHub has every CI secret',
  group: 'Infra',
  args: {
    'schema-only': {
      type: 'boolean',
      description: 'Validate .env only; skip output drift and GitHub secrets (CI)',
    },
    workers: {
      type: 'boolean',
      description:
        'Also check each deployed Worker has every env.workerSecrets name (wrangler secret list); name targets after it, else all',
    },
    env: { type: 'string', description: 'With --workers: the wrangler environment (--env)' },
    'worker-env': { type: 'string', description: 'With --workers: alias of --env' },
  },
  remote: (ctx) => !!ctx.args.workers,
  examples:
    'kit env check\nkit env check --schema-only\nkit env check --workers\nkit env check --workers edge --env production\nkit env check --json',
  // GitHub: names in env.githubSecrets in the scope the config gives them (repo, or an environment),
  // plus what a workflow that releases needs: the release secrets for configured platforms and
  // APP_DOTENV, in the environments its mobile-distribute.yml jobs run in, and each named under the
  // caller's `secrets:` (read from the workflow files, so never skipped). Names only. Skipped with
  // --schema-only, on GitHub Actions, without gh, or when gh can't list (not logged in).
  async run(ctx) {
    const { requireProject } = await import('../../cli/command')
    const { loadEnv } = await import('../../lib/env/load')
    const { outputs, checkOutputs } = await import('../../lib/env/render')
    const { emitJson } = await import('../../lib/log')
    const { ExitCode } = await import('../../lib/errors')
    const { root, config } = requireProject(ctx)
    const { KitError } = await import('../../lib/errors')
    if (ctx.args.workers && ctx.args['schema-only'])
      throw new KitError(
        '--workers cannot be combined with --schema-only',
        '--schema-only stays offline',
        ExitCode.usage,
      )
    const { assertWorkerEnvName } = await import('../../lib/env/push-run')
    const workerEnvGiven = workerEnvArg(ctx.args['worker-env'])
    if (workerEnvGiven !== undefined) assertWorkerEnvName(workerEnvGiven)
    if (ctx.args.env !== undefined && ctx.args.workers) assertWorkerEnvName(ctx.args.env, '--env')
    const given = [ctx.args.env, workerEnvGiven].filter((v): v is string => v !== undefined)
    if (new Set(given).size > 1)
      throw new KitError(
        '--env and --worker-env differ',
        '--worker-env is an alias of --env: give one',
        ExitCode.usage,
      )
    const wranglerEnv = given[0]
    if (!ctx.args.workers && (wranglerEnv || ctx.positionals.length))
      throw new KitError(
        'Worker targets and --env need --workers',
        'kit env check --workers [targets…]',
        ExitCode.usage,
      )
    const workerTargets = ctx.args.workers
      ? (await import('../../lib/env/workers-check')).workerCheckTargets(config, ctx.positionals)
      : []
    const state = await loadEnv(root, config)
    const drift = ctx.args['schema-only']
      ? []
      : checkOutputs(root, outputs(config, state.schema), state.values)
    const { checkGithubSecrets, skippedGithub } = await import('../../lib/env/github')
    const github = ctx.args['schema-only']
      ? skippedGithub('--schema-only')
      : await checkGithubSecrets(root, config)
    const workers = ctx.args.workers
      ? await (
          await import('../../lib/env/workers-check')
        ).checkWorkerSecrets(ctx, root, config, workerTargets, wranglerEnv)
      : undefined
    const workersOk = !workers || Object.values(workers).every((w) => w.status === 'ok')
    const ok =
      !state.issues.length &&
      !drift.length &&
      github.status !== 'missing' &&
      !github.unpassed.length &&
      workersOk
    // Lines Bun, dotenv and kit read differently: a warning, since the value in use may still be right.
    const { dotenvAmbiguities } = await import('../../lib/dotenv')
    const dotenv = Bun.file(`${root}/.env`)
    const ambiguous = (await dotenv.exists()) ? dotenvAmbiguities(await dotenv.text()) : []

    if (ctx.flags.json) {
      emitJson({ ok, invalid: state.issues, drift, github, ambiguous, ...(workers ? { workers } : {}) })
    } else {
      for (const i of state.issues) ctx.log.error(`${i.key}: ${i.message}`)
      for (const w of ambiguous) ctx.log.warn(`.env:${w.line} ${w.key} ${w.reason}. ${w.hint}`)
      for (const d of drift) {
        const keys = [...d.added, ...d.updated, ...d.removed]
        ctx.log.error(
          `${d.path} ${d.reason}${d.reason === 'stale' && keys.length ? `: ${keys.join(', ')}` : ''}`,
        )
      }
      for (const [target, w] of Object.entries(workers ?? {})) {
        if (w.optionalMissing.length)
          ctx.log.warn(`Worker secrets on ${target}: optional ${w.optionalMissing.join(', ')} unset`)
        if (w.status === 'missing')
          ctx.log.error(
            `Worker secrets missing on ${target}: ${w.missing.join(', ')}`,
            `kit env push --target ${target}${wranglerEnv ? ` --worker-env ${wranglerEnv}` : ''}`,
          )
        else if (w.status === 'error')
          ctx.log.error(
            `Worker secrets on ${target} could not be listed: ${w.error}`,
            'Check wrangler auth and that the Worker is deployed',
          )
      }
      if (github.status === 'missing') {
        ctx.log.error(
          `GitHub secrets missing: ${github.missing.join(', ')}`,
          'kit env push --github (from .env), or gh secret set',
        )
      } else if (github.status === 'skipped') ctx.log.dim(`- GitHub secrets: skipped (${github.reason})`)
      if (github.unpassed.length)
        ctx.log.error(
          `GitHub secrets not passed to mobile-distribute.yml: ${github.unpassed.join(', ')}`,
          "Name each under the calling job's `secrets:` (`NAME: ${{ secrets.NAME }}`); a secret kept in an environment reaches the job only when the caller names it",
        )
      for (const e of github.missingEnvironments)
        ctx.log.warn(
          `GitHub environment "${e}" does not exist: create it under the repo's Settings → Environments (kit does not create environments)`,
        )
      if (github.staleRepo.length)
        ctx.log.warn(
          `GitHub secrets: stale repo copy; delete after verifying: ${github.staleRepo.join(', ')} (the config places them in environments only)`,
        )
      if (github.optionalMissing.length)
        ctx.log.warn(`GitHub secrets: optional ${github.optionalMissing.join(', ')} unset`)
      if (github.stale.length)
        ctx.log.warn(`GitHub secrets: old names still set, delete once unused: ${github.stale.join(', ')}`)
      if (ok) {
        const checked = [
          ...(github.status === 'ok' ? ['GitHub secrets ok'] : []),
          ...(workers ? [`Worker secrets ok: ${Object.keys(workers).join(', ')}`] : []),
        ]
        ctx.log.success(checked.length ? `env ok (${checked.join('; ')})` : 'env ok')
      } else if (state.issues.length) ctx.log.info('  › fix .env, or run `kit env init`')
      else if (drift.length) ctx.log.info('  › run `kit env sync`')
    }
    if (!ok) process.exitCode = ExitCode.config
  },
})
