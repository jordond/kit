import pkg from '../../../package.json' with { type: 'json' }
import { defineCommand, requireProject } from '../../cli/command'

/**
 * `kit agents upgrade`: a prompt on stdout for a coding agent that applies the changelog entries
 * between two kit releases to this repo. `--since` defaults to the pin committed at HEAD when
 * `kit upgrade` moved it, so after `kit upgrade` it is `claude "$(kit agents upgrade)"`. When the
 * pin has not moved and npm has a newer release, it offers to run `kit upgrade` and start the new
 * copy to print the prompt (`--yes` accepts; without a terminal it only reports the release).
 */
export default defineCommand({
  description: 'Print a prompt for a coding agent to apply the kit changelog since the last upgrade',
  group: 'Setup',
  args: {
    since: { type: 'string', description: 'The kit version the repo was on (default: the pin at HEAD)' },
    to: { type: 'string', description: "The kit version to upgrade to (default: this kit's version)" },
  },
  examples: [
    'kit upgrade && claude "$(kit agents upgrade)"',
    'kit agents upgrade --since 0.19.0',
    'kit agents upgrade --json',
    'kit agents upgrade --yes       # when the pin has not moved: run kit upgrade first',
    'kit agents upgrade --dry-run   # when the pin has not moved: show the self-upgrade',
  ].join('\n'),
  async run(ctx) {
    const { root } = requireProject(ctx)
    const { ExitCode, KitError } = await import('../../lib/errors')
    const { isVersion, KIT_PACKAGE, latestVersion } = await import('../../lib/kitref')
    const { emitJson } = await import('../../lib/log')
    const { kitArgv, run, runToStderr } = await import('../../lib/proc')
    const { compareVersions, repoKit } = await import('../../lib/kit-copy')
    const { entriesBetween, kitDocsDir, parseChangelog, readKitChangelog, readKitDeclined } =
      await import('../../lib/changelog-entries')
    const {
      committedManifest,
      manifestRange,
      nothingToUpgrade,
      pinVersion,
      planUpgrade,
      scanOverrides,
      upgradePrompt,
    } = await import('../../lib/agents-upgrade')

    const version = (flag: string, value: unknown): string | undefined => {
      if (typeof value !== 'string') return undefined
      const v = value.replace(/^v/, '')
      if (isVersion(v)) return v
      throw new KitError(`--${flag} "${value}" is not a version`, 'Pass X.Y.Z', ExitCode.usage)
    }
    const since = version('since', ctx.args.since)
    const toArg = version('to', ctx.args.to)

    const repo = repoKit(root)
    if (!repo)
      throw new KitError('No package.json pins kit here', 'Run it in a repo that uses kit', ExitCode.config)
    const working = pinVersion(repo.range)
    if (!working) {
      throw new KitError(
        `${repo.manifest} does not pin ${KIT_PACKAGE} to a version (${repo.range ?? 'no dependency'})`,
        'Pass --since X.Y.Z, or pin a version range',
        ExitCode.config,
      )
    }
    const committedText = committedManifest(root, repo.manifest)
    const committed = pinVersion(committedText === undefined ? undefined : manifestRange(committedText))
    // KIT_DEV=<kit checkout>: kit runs from a local checkout, so the range ends at the newest entry of
    // that checkout's changelog (unreleased included) and starts at the pin, which never moves.
    const dev = process.env.KIT_DEV || undefined
    const devTop = dev ? parseChangelog(readKitChangelog() ?? '')[0]?.version : undefined
    const to = toArg ?? (devTop && compareVersions(devTop, pkg.version) > 0 ? devTop : pkg.version)
    const devSince = dev && since === undefined ? working : undefined

    const nothing = (v: string) => {
      if (ctx.flags.json) emitJson(nothingToUpgrade(v))
      else ctx.log.success(`already on kit ${v}, nothing to upgrade`)
    }

    // The newest release is only looked up when the pin has not moved and nothing says where from.
    let latest: string | undefined
    const settled =
      since !== undefined || devSince !== undefined || (committed !== undefined && committed !== working)
    const plan = planUpgrade({
      ...(since ? { since } : devSince ? { since: devSince } : {}),
      ...(committed ? { committed } : {}),
      working,
      to,
      toAsked: toArg !== undefined,
      ...(settled || toArg ? {} : { latest: (latest = await latestVersion()) }),
    })

    if (plan.action === 'nothing') return nothing(plan.version)

    if (plan.action === 'self-upgrade') {
      const target = toArg ?? 'the latest release'
      if (ctx.flags.dryRun) {
        if (ctx.flags.json) emitJson({ ok: true, action: 'self-upgrade', from: plan.from, to: toArg ?? null })
        else {
          ctx.log.step(`kit ${plan.from} → ${target}: would run \`kit upgrade${toArg ? ` ${toArg}` : ''}\``)
          ctx.log.step(`then \`kit agents upgrade --since ${plan.from}\` with the new copy`)
        }
        return
      }
      // It rewrites package.json, the lockfile and node_modules: never without a yes.
      const next = toArg ?? latest
      const { confirm } = await import('../../lib/prompt')
      if (!ctx.flags.yes && !ctx.flags.interactive) {
        if (ctx.flags.json)
          emitJson({ ok: true, action: 'upgrade-available', from: plan.from, latest: next ?? null })
        else {
          ctx.log.info(`kit ${plan.from} → ${next ?? 'a newer release'} is available`)
          ctx.log.dim('  kit agents upgrade --yes   (or kit upgrade, then kit agents upgrade)')
        }
        return
      }
      if (!(await confirm(ctx.flags, `Upgrade kit ${plan.from} → ${target} (runs \`kit upgrade\`)?`))) return
      if (!ctx.flags.json) ctx.log.step(`kit ${plan.from} → ${target}`)
      // Progress goes to stderr: stdout is the prompt.
      const code = await runToStderr(kitArgv('upgrade', ...(toArg ? [toArg] : [])), { cwd: root })
      if (code !== 0) {
        throw new KitError(
          `kit upgrade failed (exit ${code})`,
          'Fix that, then run this again',
          ExitCode.failed,
        )
      }
      // The install replaced the copy in node_modules; the running one is the old kit. Start the new.
      const installed = repoKit(root)?.installed
      const self = installed ? [process.execPath, '--no-env-file', installed.cli] : kitArgv()
      const again = [
        ...self,
        'agents',
        'upgrade',
        '--since',
        plan.from,
        ...(toArg ? ['--to', toArg] : []),
        ...(ctx.flags.json ? ['--json'] : []),
      ]
      const exit = await run(again, { cwd: root })
      if (exit !== 0) process.exitCode = exit
      return
    }

    if (ctx.flags.dryRun)
      ctx.log.dim('--dry-run only applies when the pin has not moved; printing the prompt')
    const changelog = readKitChangelog()
    if (changelog === undefined) {
      throw new KitError(
        'This kit copy ships no CHANGELOG.md',
        'Upgrade kit to a release that does, or read https://github.com/jordond/kit/blob/main/CHANGELOG.md',
        ExitCode.precondition,
      )
    }
    const entries = entriesBetween(changelog, plan.from, plan.to)
    const facts = {
      from: plan.from,
      to: plan.to,
      entries: entries.map((e) => e.version),
      manifest: repo.manifest,
      overrides: scanOverrides(root, ctx.config),
      docs: kitDocsDir(root),
      ...(dev ? { dev } : {}),
    }
    const prompt = upgradePrompt(facts, entries, readKitDeclined())
    if (ctx.flags.json) emitJson({ prompt, facts })
    else process.stdout.write(`${prompt}\n`)
  },
})
