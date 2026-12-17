import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import pc from 'picocolors'
import type { Flags, KitContext } from '../../cli/command'
import type { KitConfig, Track } from '../../config/schema'
import { interrupted, onCleanup } from '../cleanup'
import { ExitCode, KitError } from '../errors'
import { appFastlaneDir, runLane } from '../fastlane'
import { currentBranch, dirtyFiles, isAncestorOfHead, isShallow, push, resolveRefSha, tag } from '../git'
import { emitJson, withStdoutOnStderr } from '../log'
import { moduleKind, moduleYaml, releaseAndroidModule, requireModule } from '../module'
import { kitArgv, ProcError, runLines } from '../proc'
import { confirm, text } from '../prompt'
import { secretFile } from '../secrets'
import { commandStep, runSteps, type Step, type StepResult, stepTimings, summarize } from '../steps'
import {
  aabFromOutput,
  findAab,
  findMapping,
  keystoreProperties,
  releaseModuleYaml,
  requireWrapper,
  SENTRY_DEBUG_META,
  WRAPPER,
} from '../toolchain'
import { appleCreds, keystoreCreds, onGitHubActions, playCreds, prodConfirmed, sentryCreds } from './creds'
import { clampNotes, mobileTag, PLAY_NOTES_MAX, releaseNotes } from './notes'
import { BUILD_VALUES_SKIP, registerBuildValues, requireBuildValues } from './build-values'
import { SKIP_ENV } from './build-constants'
import { builtinPreflights } from './builtin-preflights'
import { refuseLeftoverSigning } from './local-apk'
import { loadPreflights } from './preflight'
import { androidVersionDrift, iosVersionDrift, readVersion } from './version'

/**
 * `kit release ios|android --track …` (PLAN §9.3):
 *   preconditions → preflight + resolve (tree) → confirm → build + upload + post (tree) → tag → summary.
 * The working tree is never modified: version and build reach the build as lane inputs. The one
 * exception is a Kotlin toolchain Android build, which has no build properties: the app module's
 * module.yaml gets versionName, versionCode and signing for the build and is restored after.
 */

export type Platform = 'ios' | 'android'

export interface MobileOptions {
  platform: Platform
  track: Track
  build?: number
  notes?: string
  /** `--since`: the tag or ref the default notes list commits after, instead of the last `<platform>/v*` tag. */
  since?: string
  /** Android prod staged-rollout fraction. */
  rollout?: number
  /** Android: upload as a draft release. */
  draft?: boolean
  /**
   * `--listing`, prod only: send the repo's store listing (text, and screenshots when there are any)
   * with the release.
   */
  listing?: boolean
  /** `--skip` values: preflight skipFlags. */
  skip: string[]
  /** Run `release.before`; `releaseBoth` turns it off for the second platform. Default true. */
  before?: boolean
  /** Platforms whose `release.buildValues` are checked; `releaseBoth` checks both at once. Default `[platform]`. */
  valuesFor?: Platform[]
}

export interface MobileResult {
  platform: Platform
  track: Track
  version: string
  build: number
  notes: string
  dryRun: boolean
  artifacts: Record<string, string>
  uploaded: boolean
  /** With `--listing`: what the release sends to the store listing. */
  listing?: Record<string, unknown>
  tag?: string
  tagPushed?: boolean
}

const APP_STORE_WHATS_NEW_MAX = 4000
export const DEFAULT_BRANCHES = ['main', 'release/*']

/** Branch allowed by `release.branches` (globs). In CI a detached HEAD falls back to GITHUB_REF_NAME. */
export async function checkBranch(root: string, config: KitConfig): Promise<string> {
  let branch = await currentBranch(root)
  if (branch === 'HEAD' && process.env.GITHUB_REF_NAME) branch = process.env.GITHUB_REF_NAME
  const allowed = config.release?.branches ?? DEFAULT_BRANCHES
  if (!allowed.some((g) => new Bun.Glob(g).match(branch))) {
    throw new KitError(
      `Releases run from ${allowed.join(', ')}; you are on "${branch}"`,
      'Switch branch, or add it to release.branches in kit.config.ts',
      ExitCode.precondition,
    )
  }
  return branch
}

export async function checkClean(root: string): Promise<void> {
  const dirty = await dirtyFiles(root)
  if (dirty.length) {
    throw new KitError(
      `Working tree is not clean:\n${dirty
        .slice(0, 20)
        .map((l) => `    ${l}`)
        .join('\n')}`,
      'Commit or stash first',
      ExitCode.precondition,
    )
  }
}

/**
 * §9.3 step 1 (doctor --release): fail before secrets are decoded or the store is queried.
 * `toolchain`: the Kotlin toolchain wrapper provisions its own JDK, so java isn't needed.
 */
export function checkTools(
  platform: Platform,
  which: (bin: string) => string | null = Bun.which,
  toolchain = false,
): void {
  const need = ['bundle', ...(platform === 'ios' ? ['xcodebuild'] : []), ...(toolchain ? [] : ['java'])]
  const missing = need.filter((b) => !which(b))
  if (missing.length) {
    throw new KitError(
      `Missing tools for an ${platform} release: ${missing.join(', ')}`,
      'Run `kit doctor` (Ruby + Bundler, a JDK, and Xcode for iOS)',
      ExitCode.precondition,
    )
  }
}

const abs = (root: string, p: string) => (isAbsolute(p) ? p : resolve(root, p))

/** KIT_OUTPUT_DIR keeps the artifacts; otherwise they go in a temp dir removed on exit (§9.3). */
function outputDir(): string {
  if (process.env.KIT_OUTPUT_DIR) {
    mkdirSync(process.env.KIT_OUTPUT_DIR, { recursive: true })
    return process.env.KIT_OUTPUT_DIR
  }
  const dir = mkdtempSync(join(tmpdir(), 'kit-release-'))
  onCleanup(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** The build tool's name for the app module (the Gradle lanes' task prefix) and its absolute dir. */
function moduleEnv(root: string, config: KitConfig): Record<string, string> {
  const module = releaseAndroidModule(root, config)!
  return { KIT_ANDROID_MODULE: module.name, KIT_ANDROID_MODULE_DIR: abs(root, module.dir) }
}

/** Config-derived lane inputs (bundle ids, team, package, Gradle root): shared with `kit fastlane`. */
export function laneConfigEnv(root: string, config: KitConfig): Record<string, string> {
  const ios = config.release?.ios
  const android = config.release?.android
  return {
    ...(ios
      ? {
          KIT_IOS_BUNDLE_IDS: ios.bundleIds.join(','),
          KIT_IOS_BUNDLE_ID: ios.bundleIds[0]!,
          KIT_IOS_PROJECT: abs(root, ios.project),
          KIT_IOS_SCHEME: ios.scheme,
          KIT_IOS_TEAM_ID: ios.teamId ?? '', // explicit: empty is "no team", an inherited one is not
        }
      : {}),
    ...(android ? { KIT_ANDROID_PACKAGE: android.packageName } : {}),
    ...(android && moduleKind(config) ? moduleEnv(root, config) : {}),
    ...(config.gradle ? { KIT_GRADLE_ROOT: abs(root, config.gradle.root) } : {}),
  }
}

/** A step that runs one lane; a non-zero exit fails it with the lane's output. */
export function laneStep(
  title: string,
  appRoot: string,
  platform: Platform,
  lane: string,
  env: () => Record<string, string>,
  onOutputs: (o: Record<string, string>) => void = () => {},
): Step {
  return {
    title,
    task: async (update) => {
      const r = await runLane(appRoot, platform, lane, { env: env(), onLine: update })
      if (r.code !== 0) {
        const { ProcError } = await import('../proc')
        throw new ProcError(['fastlane', platform, lane], r.code, r.output)
      }
      onOutputs(r.outputs)
    },
  }
}

function failed(results: StepResult[]): boolean {
  return results.some((r) => !r.ok)
}

/** Ask per §9.1. Returns false when the user declines. */
export async function confirmTrack(flags: Flags, track: Track, summary: string): Promise<boolean> {
  if (flags.dryRun || track === 'internal') return true
  if (track !== 'prod') return confirm(flags, `Release ${summary}?`)
  // prod: GitHub Actions runs it in the `production` environment, which needs reviewer approval (§9.6).
  // `--yes-prod` answers it for this run. Only GITHUB_ACTIONS counts: CI=true can come from a shell or .env.
  if (prodConfirmed(flags)) return true
  const typed = await text({ ...flags, yes: false }, `Type "prod" to release ${summary} to production`, {
    hint: 'Production releases need a terminal (or --yes-prod, or CI with the production environment)',
  })
  return typed.trim() === 'prod'
}

type Doc = Record<string, unknown>

/** A release checked up to its confirmation, or the `--json` document of the preflight that stopped it. */
export type PreparedRelease =
  | { ok: false; doc: Doc }
  | {
      ok: true
      /** `<app> <platform> <version> (<build>) → <where>` */
      summary: string
      /** Print the summary, branch, notes and listing (not with `--json`). */
      show: () => void
      /** Build, upload, tag. Returns the `--json` document; a failure sets `process.exitCode`. */
      run: () => Promise<Doc>
    }

export async function releaseMobile(
  ctx: Pick<KitContext, 'root' | 'config' | 'flags' | 'log'>,
  opts: MobileOptions,
): Promise<void> {
  const prepared = await prepareMobile(ctx, opts)
  if (prepared.ok) {
    prepared.show()
    if (!(await confirmTrack(ctx.flags, opts.track, prepared.summary))) {
      throw new KitError('Release cancelled', undefined, ExitCode.interrupted)
    }
  }
  const doc = prepared.ok ? await prepared.run() : prepared.doc
  if (ctx.flags.json) emitJson(doc)
}

/**
 * `kit release mobile`: both platforms pass their preflight before either is built, one confirmation
 * covers both, then Android and iOS release in turn. A failed Android release stops before iOS.
 */
export async function releaseBoth(
  ctx: Pick<KitContext, 'root' | 'config' | 'flags' | 'log'>,
  opts: Omit<MobileOptions, 'platform' | 'build'> & { build?: number; code?: number },
): Promise<void> {
  const config = ctx.config as KitConfig
  const missing = (['android', 'ios'] as const).filter((p) => !config.release?.[p])
  if (missing.length) {
    throw new KitError(
      `kit release mobile needs release.ios and release.android; kit.config.ts has no ${missing.map((p) => `release.${p}`).join(' or ')}`,
      'Release one platform with `kit release ios` or `kit release android`',
      ExitCode.config,
    )
  }
  const { code, build, ...shared } = opts
  const releases: Doc[] = []
  const emit = () => {
    if (ctx.flags.json) emitJson({ ok: releases.every((r) => r.ok === true), track: opts.track, releases })
  }
  const ready: Extract<PreparedRelease, { ok: true }>[] = []
  for (const platform of ['android', 'ios'] as const) {
    const prepared = await prepareMobile(ctx, {
      ...shared,
      platform,
      build: platform === 'android' ? code : build,
      // Both platforms' problems in one report, before the first store call.
      valuesFor: platform === 'android' ? ['android', 'ios'] : [],
      // Android-only flags: the iOS half ignores them.
      ...(platform === 'ios' ? { rollout: undefined, draft: undefined, before: false } : {}),
    })
    if (!prepared.ok) {
      releases.push(prepared.doc)
      emit()
      return
    }
    ready.push(prepared)
  }
  for (const r of ready) r.show()
  if (!(await confirmTrack(ctx.flags, opts.track, ready.map((r) => r.summary).join(' and ')))) {
    throw new KitError('Release cancelled', undefined, ExitCode.interrupted)
  }
  for (const [i, r] of ready.entries()) {
    const doc = await r.run()
    releases.push(doc)
    if (doc.ok !== true) {
      if (i === 0) ctx.log.warn('Android release failed: iOS was not released')
      else ctx.log.warn('Android is released; retry iOS alone with `kit release ios`')
      break
    }
  }
  emit()
}

async function prepareMobile(
  ctx: Pick<KitContext, 'root' | 'config' | 'flags' | 'log'>,
  opts: MobileOptions,
): Promise<PreparedRelease> {
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const { root, config } = ctx as { root: string; config: KitConfig }
  const { platform, track } = opts
  const flags = ctx.flags
  const ios = config.release?.ios
  const android = config.release?.android
  if (platform === 'ios' && !ios) {
    throw new KitError('No release.ios in kit.config.ts', undefined, ExitCode.config)
  }
  if (platform === 'android' && !android) {
    throw new KitError('No release.android in kit.config.ts', undefined, ExitCode.config)
  }
  if (platform === 'android' && !config.gradle && !config.toolchain) {
    throw new KitError(
      'Android releases need gradle.root or toolchain.root in kit.config.ts',
      undefined,
      ExitCode.config,
    )
  }
  const toolchain = !!config.toolchain
  if (platform === 'android' && android?.sentry && !toolchain) {
    throw new KitError(
      'release.android.sentry needs toolchain.root',
      "A Gradle build uploads its R8 mapping with Sentry's Gradle plugin",
      ExitCode.config,
    )
  }
  if (platform === 'ios' && process.platform !== 'darwin') {
    throw new KitError('iOS releases need macOS (xcodebuild)', undefined, ExitCode.precondition)
  }

  // ---- preconditions
  let notes = opts.notes?.trim()
  let since: string | undefined
  if (opts.since) {
    if (notes) {
      throw new KitError(
        '--since and --notes conflict',
        '--since picks the commits the default notes list',
        ExitCode.usage,
      )
    }
    since = await resolveRefSha(opts.since, root)
    if (!since) {
      throw new KitError(
        `--since ${opts.since} is not a commit in this repo`,
        'Check the spelling, or fetch it first (git fetch --tags, or the branch)',
        ExitCode.usage,
      )
    }
    if (!(await isAncestorOfHead(since, root))) {
      const shallow = await isShallow(root)
      throw new KitError(
        shallow
          ? `--since ${opts.since} is not reachable from HEAD in this shallow clone`
          : `--since ${opts.since} is not an ancestor of HEAD`,
        shallow
          ? 'Fetch the full history: git fetch --unshallow (fetch-depth: 0 in CI)'
          : 'The default notes list commits between the ref and HEAD: pick a ref on this branch',
        ExitCode.usage,
      )
    }
  }
  if (platform === 'ios' && track === 'prod' && !flags.dryRun) {
    if (!notes) {
      throw new KitError(
        '--track prod needs --notes "<What\'s New>"',
        'App Store Connect rejects an update without it, and users read it',
        ExitCode.usage,
      )
    }
    if (notes.length > APP_STORE_WHATS_NEW_MAX) {
      throw new KitError(`--notes is ${notes.length} chars; the App Store allows ${APP_STORE_WHATS_NEW_MAX}`)
    }
  }
  if (opts.listing && track !== 'prod') {
    throw new KitError(
      `--listing needs --track prod, got ${track}`,
      `The store listing is public whatever the track. \`kit release metadata push ${platform}\` sends it on its own`,
      ExitCode.usage,
    )
  }
  // Checked here, before the build: a listing the store would refuse must not cost a build.
  const listing = opts.listing
    ? (await import('./metadata')).releaseListing(root, config, platform)
    : undefined
  const rollout = opts.rollout ?? android?.prodRollout ?? 0.1
  const phased = ios?.phasedRelease ?? true
  if (!(rollout > 0 && rollout <= 1)) {
    throw new KitError(`--rollout must be in (0, 1], got ${rollout}`, undefined, ExitCode.usage)
  }
  if (opts.build !== undefined && !(Number.isInteger(opts.build) && opts.build > 0)) {
    throw new KitError(`--build must be a positive integer, got ${opts.build}`, undefined, ExitCode.usage)
  }
  checkTools(platform, Bun.which, toolchain)
  if (platform === 'android' && toolchain) requireWrapper(root, config)
  await checkClean(root)
  const branch = await checkBranch(root, config)
  const version = readVersion(root, config, platform)
  if (platform === 'ios') {
    const drift = iosVersionDrift(root, config)
    if (drift) {
      throw new KitError(
        `iOS version drift: ${config.versions!.file} says ${drift.toml}, ${drift.file} says ${drift.xcconfig ?? '(no MARKETING_VERSION)'}`,
        'Set MARKETING_VERSION to the TOML version and commit (`kit version bump` keeps them together)',
        ExitCode.precondition,
      )
    }
  }
  if (platform === 'android' && toolchain) {
    const drift = androidVersionDrift(root, config)
    if (drift) {
      throw new KitError(
        `Android version drift: ${config.versions!.file} says ${drift.toml}, ${drift.file} says ${drift.module}`,
        'Set versionName to the TOML version and commit (`kit version bump` keeps them together)',
        ExitCode.precondition,
      )
    }
  }
  const appRoot = appFastlaneDir(root, config)

  // ---- build values (before any lane, and before `release.before`)
  const valuesFor = opts.valuesFor ?? [platform]
  if (valuesFor.length && config.release?.buildValues) {
    if (opts.skip.includes(BUILD_VALUES_SKIP)) {
      registerBuildValues(config)
      process.env[SKIP_ENV] = '1'
      ctx.log.warn(`skipped preflight: build values (--skip ${BUILD_VALUES_SKIP})`)
    } else await requireBuildValues(root, config, valuesFor)
  }

  // ---- secrets (before any lane: next_build needs the ASC key)
  const secrets: Record<string, string> = {
    ...(platform === 'ios'
      ? appleCreds({ match: true, ci: onGitHubActions() }).env
      : { ...playCreds(), ...keystoreCreds() }),
    ...sentryCreds(platform === 'ios' ? ios?.sentry : android?.sentry),
  }

  const common: Record<string, string> = { ...secrets, ...laneConfigEnv(root, config) }

  // ---- preflight + resolve
  const preflights = [...builtinPreflights(root, config), ...(await loadPreflights(root, config))].filter(
    (p) => !p.platforms || p.platforms.includes(platform),
  )
  const pre: Step[] = []
  // `release.before`: kit commands (`env sync …`) that make the files the build reads. They run first among the preflight steps, after the tree, branch,
  // version and tool checks.
  const before = opts.before === false ? [] : (config.release?.before ?? [])
  const beforeTitles = new Set<string>()
  for (const entry of before) {
    const argv = entry.trim().split(/\s+/).filter(Boolean)
    if (!argv.length) continue
    const title = `kit ${argv.join(' ')}`
    beforeTitles.add(title)
    pre.push(commandStep(title, kitArgv(...argv, ...(flags.yes ? ['--yes'] : [])), { cwd: root }))
  }
  for (const p of preflights) {
    if (p.skipFlag && opts.skip.includes(p.skipFlag)) {
      ctx.log.warn(`skipped preflight: ${p.title} (--skip ${p.skipFlag})`)
      continue
    }
    pre.push({
      title: p.title,
      task: () => p.check({ root, config, flags, log: ctx.log }, { platform, track, version }),
    })
  }
  if (platform === 'android') {
    for (const g of android!.gates ?? []) {
      if (!g.tracks.includes(track)) continue
      pre.push(
        toolchain
          ? commandStep(`gate kotlin ${g.task}`, [WRAPPER, ...g.task.split(/\s+/).filter(Boolean)], {
              cwd: abs(root, config.toolchain!.root),
            })
          : commandStep(`gate ${g.task}`, ['./gradlew', g.task], { cwd: abs(root, config.gradle!.root) }),
      )
    }
  }
  let build = opts.build
  if (build === undefined) {
    const lane = platform === 'ios' ? 'next_build' : 'next_code'
    pre.push(
      laneStep(
        `next ${platform === 'ios' ? 'build number' : 'version code'}`,
        appRoot,
        platform,
        lane,
        () => common,
        (o) => {
          const n = Number(o[platform === 'ios' ? 'NEXT_BUILD' : 'NEXT_CODE'])
          if (!Number.isInteger(n) || n <= 0)
            throw new KitError(`fastlane ${platform} ${lane} reported no number`)
          build = n
        },
      ),
    )
  }
  if (pre.length) {
    const results = await withStdoutOnStderr(() =>
      runSteps([{ title: 'preflight', steps: pre }], flags, { bail: true }),
    )
    if (failed(results)) {
      const stepFailed = results.find((r) => !r.ok)
      const hint =
        stepFailed && beforeTitles.has(stepFailed.title)
          ? `release.before runs \`${stepFailed.title}\`; run it alone to see why it failed`
          : `Pass --build/--code to skip the store lookup`
      const code = summarize('preflight', results, started, hint)
      process.exitCode = code === 130 ? 130 : ExitCode.precondition
      return { ok: false, doc: { platform, track, ok: false, stage: 'preflight', results, ms: elapsed() } }
    }
  }
  if (before.length) {
    try {
      await checkClean(root)
    } catch (e) {
      if (e instanceof KitError)
        throw new KitError(
          e.message,
          'A release.before step or a preflight left uncommitted files: gitignore what a release.before step writes',
          ExitCode.precondition,
        )
      throw e
    }
  }
  if (build === undefined) throw new KitError('No build number resolved')
  const resolved: number = build

  if (!notes) {
    const r = await releaseNotes(platform, root, since)
    notes = r.notes || `${platform} ${version} (${build})`
  }
  if (platform === 'android') notes = clampNotes(notes, config.release?.notes?.maxLength ?? PLAY_NOTES_MAX)

  // ---- confirm
  const where =
    platform === 'ios'
      ? track === 'prod'
        ? `App Store (${phased ? 'phased, ' : ''}manual release)`
        : track === 'internal'
          ? 'TestFlight internal'
          : `TestFlight group "${ios!.testflightGroups?.[track] ?? track}"`
      : `Play ${track === 'prod' ? 'production' : track}${track === 'prod' ? ` (rollout ${rollout})` : ''}${opts.draft ? ' as draft' : ''}`
  const summary = `${config.name} ${platform} ${version} (${build}) → ${where}`
  const show = () => {
    if (flags.json) return
    process.stderr.write(
      `\n${pc.bold(summary)}${flags.dryRun ? pc.yellow('  [dry run: build only, no upload]') : ''}\n${pc.dim(`branch ${branch}`)}\n${pc.dim(notes.replace(/^/gm, '  '))}\n\n`,
    )
    if (listing) {
      process.stderr.write(
        `${pc.bold(`with the store listing: ${listing.what}`)}\n${pc.dim(listing.lines.map((l) => `  ${l}`).join('\n'))}\n\n`,
      )
      for (const w of listing.warnings) ctx.log.warn(w)
    }
  }

  // ---- build + upload + post
  const run = async (): Promise<Doc> => {
    const build = resolved
    const out = outputDir()
    const artifacts: Record<string, string> = {}
    const steps: Step[] = []
    /**
     * After the tag, or after a store lane that failed: a failure here warns but doesn't fail a release
     * the store already has.
     */
    const post: Step[] = []
    /** After the tag of a release that went up. A failure warns like `post`. */
    const after: Step[] = []
    // kit.release bakes BuildConstants.IS_INTERNAL from KIT_INTERNAL (Gradle and the Xcode script phase
    // inherit it). A build promoted from internal to a later track keeps it. Always explicit: the lane
    // inherits the shell and the root `.env`, and a stray KIT_INTERNAL=1 there must not mark a prod build.
    const internalFlag: Record<string, string> = { KIT_INTERNAL: track === 'internal' ? '1' : '0' }
    if (platform === 'ios') {
      steps.push(
        laneStep(
          'build',
          appRoot,
          'ios',
          'build',
          () => ({
            ...common,
            KIT_IOS_PROJECT: abs(root, ios!.project),
            KIT_IOS_SCHEME: ios!.scheme,
            KIT_IOS_VERSION: version,
            KIT_IOS_BUILD: String(build),
            ...internalFlag,
            KIT_IOS_OUTPUT: join(out, ios!.output),
          }),
          (o) => {
            if (o.ARTIFACT_IPA) artifacts.ipa = o.ARTIFACT_IPA
            if (o.ARTIFACT_DSYM) artifacts.dsym = o.ARTIFACT_DSYM
          },
        ),
      )
      if (!flags.dryRun) {
        const groups = track === 'alpha' || track === 'beta' ? (ios!.testflightGroups?.[track] ?? track) : ''
        steps.push(
          laneStep(
            track === 'prod' ? 'upload App Store' : 'upload TestFlight',
            appRoot,
            'ios',
            track === 'prod' ? 'upload_appstore' : 'upload_testflight',
            () => ({
              ...common,
              KIT_IOS_IPA: required(artifacts.ipa, 'ipa'),
              KIT_TESTFLIGHT_GROUPS: groups,
              KIT_RELEASE_NOTES: notes!,
              ...(track === 'prod' ? { KIT_APPSTORE_PHASED: phased ? '1' : '0' } : {}),
              // Explicit either way, so an inherited value never decides it. deliver sends the
              // listing in the run that submits: the version's listing is locked once in review.
              KIT_RELEASE_LISTING: listing ? '1' : '0',
              ...listing?.env,
            }),
          ),
        )
        if (ios!.sentry) {
          post.push(
            laneStep('upload dSYMs', appRoot, 'ios', 'upload_symbols', () => ({
              ...common,
              KIT_IOS_DSYM: required(artifacts.dsym, 'dSYM'),
              KIT_SENTRY_ORG: ios!.sentry!.org,
              KIT_SENTRY_PROJECT: ios!.sentry!.project,
            })),
          )
        }
      }
    } else {
      // Gradle writes into the module's build outputs; KIT_OUTPUT_DIR gets a copy (CI uploads it).
      const keep = (p: string) => {
        if (!process.env.KIT_OUTPUT_DIR) return p
        const dest = join(out, basename(p))
        copyFileSync(p, dest)
        return dest
      }
      const sentry = android!.sentry
      // Written into the bundle before it is built, then named in the mapping upload.
      const proguardUuid = sentry ? randomUUID() : undefined
      if (toolchain) {
        steps.push(
          toolchainBuildStep(root, config, {
            version,
            code: build,
            keystore: common.KIT_ANDROID_KEYSTORE_FILE!,
            env: internalFlag,
            proguardUuid,
            onArtifact: (aab) => {
              artifacts.aab = keep(aab)
            },
            onMapping: proguardUuid
              ? (mapping) => {
                  artifacts.mapping = keep(mapping)
                }
              : undefined,
          }),
        )
      } else {
        steps.push(
          laneStep(
            'build',
            appRoot,
            'android',
            'build',
            () => ({
              ...common,
              KIT_ANDROID_VERSION: version,
              KIT_ANDROID_CODE: String(build),
              ...internalFlag,
            }),
            (o) => {
              if (o.ARTIFACT_AAB) artifacts.aab = keep(o.ARTIFACT_AAB)
              if (o.ARTIFACT_APK) artifacts.apk = keep(o.ARTIFACT_APK)
            },
          ),
        )
      }
      if (!flags.dryRun) {
        steps.push(
          laneStep(`upload Play ${track}`, appRoot, 'android', 'upload_play', () => ({
            ...common,
            KIT_ANDROID_AAB: required(artifacts.aab, 'aab'),
            KIT_ANDROID_CODE: String(build),
            KIT_PLAY_TRACK: track,
            ...(track === 'prod' ? { KIT_PLAY_ROLLOUT: String(rollout) } : {}),
            // Explicit either way, so an inherited value never decides it.
            KIT_PLAY_DRAFT: opts.draft ? '1' : '0',
            KIT_RELEASE_NOTES: notes!,
          })),
        )
        // Play takes a listing at any time, so it goes up on its own once the build is in.
        if (listing) {
          after.push(
            laneStep('push Google Play listing', appRoot, 'android', 'metadata_push', () => ({
              ...common,
              ...listing.env,
            })),
          )
        }
        if (sentry && proguardUuid) {
          post.push(
            laneStep('upload R8 mapping', appRoot, 'android', 'upload_mapping', () => ({
              ...common,
              KIT_ANDROID_MAPPING: required(artifacts.mapping, 'R8 mapping'),
              KIT_SENTRY_PROGUARD_UUID: proguardUuid,
              KIT_SENTRY_ORG: sentry.org,
              KIT_SENTRY_PROJECT: sentry.project,
            })),
          )
        }
      }
    }
    const results = await runSteps([{ title: `${platform} ${track}`, steps }], flags, { bail: true })
    const result: MobileResult = {
      platform,
      track,
      version,
      build,
      notes,
      dryRun: flags.dryRun,
      artifacts,
      uploaded: false,
      ...(listing ? { listing: listing.json } : {}),
    }
    const runPost = async (when: string, todo: Step[] = post): Promise<StepResult[]> => {
      if (!todo.length) return []
      const postResults = await runSteps([{ title: 'post', steps: todo }], flags)
      for (const p of postResults.filter((x) => !x.ok)) {
        const msg = `${p.title} failed ${when}: ${p.error ?? ''}`
        ctx.log.warn(msg)
        if (onGitHubActions())
          process.stderr.write(`::warning title=kit release::${msg.replace(/\r?\n/g, ' ')}\n`)
      }
      return postResults
    }
    const postJson = (postResults: StepResult[]) =>
      postResults.map((p) => ({ title: p.title, ok: p.ok, ms: Math.round(p.ms) }))

    // Steps skipped by an interrupt record no result, so count them too.
    if (failed(results) || results.length !== steps.length || interrupted()) {
      // A store lane can fail with the binary already in the store (deliver uploads, then submits for
      // review), so a build that reached the upload step still gets its symbols.
      const reachedUpload = results.length === steps.length && results[0]?.ok === true && !interrupted()
      const postResults = reachedUpload
        ? await runPost('after the failed upload (the store may hold this build without its symbols)')
        : []
      process.exitCode = summarize(`release ${platform}`, results, started)
      return { ...result, ok: false, results, post: postJson(postResults), ms: elapsed() }
    }
    result.uploaded = !flags.dryRun

    // ---- tag (only after a successful upload; never forced)
    if (!flags.dryRun) {
      const name = mobileTag(platform, version, build)
      result.tag = name
      try {
        await tag(name, { cwd: root, message: `${platform} ${version} (${build}) → ${track}` })
        await push([`refs/tags/${name}`], { cwd: root })
        result.tagPushed = true
      } catch (e) {
        result.tagPushed = false
        const msg = `uploaded, but tagging ${name} failed: ${e instanceof Error ? e.message : String(e)}`
        ctx.log.warn(msg)
        if (onGitHubActions())
          process.stderr.write(`::warning title=kit release::${msg.replace(/\r?\n/g, ' ')}\n`)
        ctx.log.dim(
          `  › git tag -a ${name} -m "${platform} ${version} (${build})" && git push origin ${name}`,
        )
      }
    }

    const postResults = await runPost('after the upload (the release stands)', [...post, ...after])

    const doc = {
      ...result,
      ok: true,
      post: postJson(postResults),
      steps: stepTimings(results),
      ms: elapsed(),
    }
    summarize(`release ${platform}`, results, started)
    if (!flags.json) {
      for (const [k, v] of Object.entries(artifacts)) ctx.log.dim(`  ${k}: ${v}`)
      if (!process.env.KIT_OUTPUT_DIR && Object.keys(artifacts).length) {
        ctx.log.dim('  (temp artifacts are removed on exit; set KIT_OUTPUT_DIR to keep them)')
      }
      if (result.tag) ctx.log.dim(`  tag: ${result.tag}${result.tagPushed ? '' : ' (not pushed)'}`)
    }
    return doc
  }
  return { ok: true, summary, show, run }
}

function required(value: string | undefined, what: string): string {
  if (!value) throw new KitError(`The build lane reported no ${what}`)
  return value
}

/**
 * `./kotlin package -m <module>` with the release values written into the module's module.yaml:
 * versionName, versionCode, and signing pointing at a keystore.properties in kit's 0600 temp dir.
 * The file is restored after the build, on failure, and on Ctrl-C.
 */
export function toolchainBuildStep(
  root: string,
  config: KitConfig,
  opts: {
    version: string
    code: number
    /** Decoded upload keystore (KIT_ANDROID_KEYSTORE_FILE). */
    keystore: string
    env?: Record<string, string>
    /** Set: the bundle carries it in `assets/sentry-debug-meta.properties`, and [onMapping] gets the R8 mapping. */
    proguardUuid?: string
    onArtifact: (aab: string) => void
    onMapping?: (mapping: string) => void
  },
): Step {
  const module = releaseAndroidModule(root, config, 'toolchain')!
  return {
    title: `build (kotlin package -m ${module.name})`,
    task: async (update) => {
      const dir = requireWrapper(root, config)
      const rel = moduleYaml(requireModule(root, config, module))
      const path = join(root, rel)
      const before = readFileSync(path, 'utf8')
      refuseLeftoverSigning(before, rel)
      const props = secretFile(
        'keystore.properties',
        keystoreProperties(
          opts.keystore,
          process.env.ANDROID_KEYSTORE_ALIAS!.trim(),
          process.env.ANDROID_KEYSTORE_PASSWORD!,
        ),
      )
      const after = releaseModuleYaml(
        before,
        { version: opts.version, code: opts.code, signingProperties: props },
        rel,
      )
      const meta = opts.proguardUuid ? join(root, module.dir, SENTRY_DEBUG_META) : undefined
      const metaBefore = meta && existsSync(meta) ? readFileSync(meta, 'utf8') : undefined
      const restore = () => {
        writeFileSync(path, before)
        if (!meta) return
        if (metaBefore === undefined) rmSync(meta, { force: true })
        else writeFileSync(meta, metaBefore)
      }
      const off = onCleanup(restore)
      writeFileSync(path, after)
      if (meta) {
        mkdirSync(dirname(meta), { recursive: true })
        writeFileSync(meta, `io.sentry.ProguardUuids=${opts.proguardUuid}\n`)
      }
      try {
        const cmd = [WRAPPER, 'package', '-m', module.name]
        const { code, output } = await runLines(cmd, { cwd: dir, env: opts.env, onLine: update })
        if (code !== 0) throw new ProcError(cmd, code, output)
        const aab = aabFromOutput(output, dir) ?? findAab(dir, module)
        if (!aab) {
          throw new KitError(
            `kotlin package -m ${module.name} reported no .aab`,
            `Look under ${join(config.toolchain!.root, 'build/tasks')}; the toolchain's output layout may have changed`,
          )
        }
        opts.onArtifact(aab)
        if (opts.onMapping) {
          const mapping = findMapping(dir, module, aab)
          if (!mapping) {
            throw new KitError(
              `kotlin package -m ${module.name} wrote no R8 mapping`,
              'Is minification off? Without a mapping, Sentry cannot read the release stack traces',
            )
          }
          opts.onMapping(mapping)
        }
      } finally {
        restore()
        off()
      }
    },
  }
}
