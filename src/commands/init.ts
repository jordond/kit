import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import pkg from '../../package.json' with { type: 'json' }
import { defineCommand } from '../cli/command'
import { KIT_DIR } from '../config/load'
import type { KitConfig } from '../config/schema'
import type { CompletionState, Shell } from '../lib/completion'
import { KIT_CODE_DIRS, KIT_TSCONFIG_FILE } from '../lib/kit-target'
import { installDirOf, type PackageManager } from '../lib/pm'

/**
 * `kit init`, existing-repo mode (brewd `cli init` + WhaleSay `ws init`, generalized): `.env` from
 * `.env.example`, the optional mise.toml scaffold and `mise install`, install, the optional
 * lefthook.yml scaffold and `lefthook install`, an install in every target directory that keeps its
 * own packages, `kit env sync`, `wrangler types` (the target's own script when it has one), then
 * the native side: `gradle.init` tasks (needs java, and an Android SDK when release.android is set)
 * or the Kotlin toolchain's `toolchain.init` (default: `./kotlin --version`, which downloads it),
 * and `bundle install` where a Gemfile is (the Gradle root, else the repo root), and with `--agents`
 * the guide for coding agents in AGENTS.md (src/lib/agents.ts; `--hooks` adds the Claude Code hook). A missing tool
 * skips its step with a hint instead of failing, so a JS-only machine still ends up set up; a missing
 * mise or lefthook is also warned about under the step list.
 * Idempotent: whatever is already there is skipped. Every step runs even after a failure, so one
 * pass surfaces every problem; the exit code is 1 if any failed.
 *
 * New-repo mode (no kit.config.ts yet): `--template toolchain|gradle` writes the kit files first
 * (src/lib/scaffold.ts), then the steps above run against the new config. A Kotlin toolchain
 * project (a `kotlin` wrapper and project.yaml) is offered the toolchain template.
 */

export type Scaffold = 'mise' | 'lefthook'

const CONFIG_FILE_NAME = 'kit.config.ts'
const KIT_TSCONFIG_PATH = join(KIT_DIR, 'tsconfig.json')

/** The tool behind each scaffold: what init runs once the config file is there, and where to get it. */
const TOOL_INSTALL: Record<Scaffold, { cmd: string[]; url: string }> = {
  mise: { cmd: ['mise', 'install'], url: 'https://mise.jdx.dev' },
  lefthook: { cmd: ['lefthook', 'install'], url: 'https://lefthook.dev' },
}

export const SCAFFOLDS: Record<Scaffold, { file: string; alt: string[]; template: string }> = {
  mise: { file: 'mise.toml', alt: ['.mise.toml'], template: 'mise.toml' },
  lefthook: { file: 'lefthook.yml', alt: ['lefthook.yaml', '.lefthook.yml'], template: 'lefthook.yml' },
}

/**
 * The template file of a scaffold, under kit's `templates/`. A Kotlin toolchain repo gets its own
 * mise.toml: bun and ktlint, no java (the toolchain provisions its JDK).
 */
export function scaffoldTemplate(scaffold: Scaffold, toolchain: boolean): string {
  const { template } = SCAFFOLDS[scaffold]
  return scaffold === 'mise' && toolchain ? join('toolchain', template) : template
}

/** How a git hook reaches kit: the repo's own copy when kit lives in `.kit/`, else the one on PATH. */
export function hookKit(kitDir: string): string {
  return kitDir === '.' ? 'kit' : `./${kitDir}/node_modules/.bin/kit`
}

/** The line a git hook runs before `kit`, so a clone without kit says how to install it. */
export function hookGuard(kitDir: string): string {
  return kitDir === '.'
    ? 'command -v kit >/dev/null || { echo "kit is not on PATH: run bun add -g @jordond/kit" >&2; exit 1; }'
    : `test -x ./${kitDir}/node_modules/.bin/kit || { echo "kit is not installed: run bun install --cwd ${kitDir}" >&2; exit 1; }`
}

export interface InitState {
  root: string
  config: KitConfig | undefined
  exists: (repoPath: string) => boolean
  pm: PackageManager
  /** Scaffolds the user accepted (or `--yes` did). */
  accepted: Scaffold[]
  /** Why a missing scaffold isn't written, when nobody could be asked. */
  declinedReason?: string
  /** argv prefix that runs this kit (`bun --no-env-file …/cli.ts`). */
  self: string[]
  /** A node_modules binary run with the package manager of `cwd` (`bun x wrangler …`). */
  exec: (cwd: string, bin: string, ...args: string[]) => string[]
  /** Scripts of `<repoPath>/package.json`. Default: none. */
  scripts?: (repoPath: string) => Record<string, string> | undefined
  /** Repo paths `<repoPath>/package.json` depends on by `file:` or `link:`. Default: none. */
  localDeps?: (repoPath: string) => string[]
  /** Whether a tool is on PATH. Default: nothing is. */
  which?: (bin: string) => boolean
  /** The root is inside a git work tree (`lefthook install` needs one). */
  git?: boolean
  /** lefthook is a dependency in package.json, so it runs through the package manager. */
  lefthookDep?: boolean
  /** Bundler env for kit's fastlane Gemfile. */
  bundleEnv?: () => Record<string, string>
  /** ANDROID_HOME / ANDROID_SDK_ROOT set, or sdk.dir in `<gradle root>/local.properties`. */
  androidSdk?: boolean
  platform?: NodeJS.Platform
  /** `--js-only`: skip the Gradle, Kotlin toolchain and bundler steps. */
  jsOnly?: boolean
  /** Shell completion for the user's shell; undefined (CI, unknown shell) plans nothing. */
  completion?: CompletionState
  /** The agent guide (AGENTS.md); undefined (no config yet) plans nothing. `skip` is why it is not written. */
  agents?: { hooks: boolean; skip?: string }
}

export type InitAction =
  | { kind: 'env-file'; title: string }
  | { kind: 'scaffold'; title: string; scaffold: Scaffold }
  /** `.kit/tsconfig.json`: one line extending kit's base. */
  | { kind: 'kit-tsconfig'; title: string }
  | { kind: 'cmd'; title: string; cmd: string[]; cwd: string; env?: Record<string, string> }
  | { kind: 'completion'; title: string; shell: Shell; file: string; rc?: string }
  | { kind: 'agents'; title: string; hooks: boolean }
  /** `warn`: the step was wanted and could not run (a missing tool), so it is repeated as a warning. */
  | { kind: 'skip'; title: string; reason: string; warn?: true }

const WRANGLER_CONFIGS = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml']

/** Script names repos give their `wrangler types` call (`cf-typegen` is create-cloudflare's). */
const TYPES_SCRIPTS = ['types', 'cf-typegen', 'typegen']

/**
 * The target's own script that generates the types, when it has one. Its flags decide what the
 * committed file holds (`--env-file`, `--strict-vars`), so a bare `wrangler types` would rewrite the
 * file, and add the names in a local .dev.vars to it.
 */
function typesScript(scripts: Record<string, string> | undefined): string | undefined {
  return TYPES_SCRIPTS.find(
    (n) => /\bwrangler\s+types\b/.test(scripts?.[n] ?? '') && !/--check\b/.test(scripts![n]!),
  )
}

/** What init would do, in order. Pure: everything it reads comes in through `state`. */
export function planInit(s: InitState): InitAction[] {
  const plan: InitAction[] = []
  if (!s.exists('.env.example')) plan.push({ kind: 'skip', title: '.env', reason: 'no .env.example' })
  else if (s.exists('.env')) plan.push({ kind: 'skip', title: '.env', reason: 'already exists' })
  else plan.push({ kind: 'env-file', title: '.env from .env.example' })

  // The repo's kit code gets kit's compiler options: editors and `kit check kit` read this file.
  const kitCode = [CONFIG_FILE_NAME, ...KIT_CODE_DIRS].some((f) => s.exists(join(KIT_DIR, f)))
  if (kitCode && !s.exists(KIT_TSCONFIG_PATH)) plan.push({ kind: 'kit-tsconfig', title: KIT_TSCONFIG_PATH })

  // mise first: it provides the runtimes the installs below use.
  plan.push(...planTool(s, 'mise'))

  if (s.exists('package.json')) {
    plan.push({ kind: 'cmd', title: `${s.pm} install`, cmd: [s.pm, 'install'], cwd: s.root })
  } else if (!s.exists(join(KIT_DIR, 'package.json'))) {
    plan.push({ kind: 'skip', title: 'install', reason: 'no package.json' })
  }
  // kit's own install dir (a Kotlin toolchain repo keeps package.json out of the root).
  if (s.exists(join(KIT_DIR, 'package.json'))) {
    plan.push({
      kind: 'cmd',
      title: `bun install (${KIT_DIR})`,
      cmd: ['bun', 'install'],
      cwd: join(s.root, KIT_DIR),
    })
  }

  // A target that keeps its own packages (a lockfile or package.json below the root): the two
  // installs above do not reach it, and the steps below run its binaries.
  const installs = new Map<string, PackageManager>()
  for (const t of Object.values(s.config?.targets ?? {})) {
    const at = installDirOf(t.dir, s.exists)
    if (!at || at.dir === '.' || at.dir === KIT_DIR || !s.exists(join(at.dir, 'package.json'))) continue
    if (!installs.has(at.dir)) installs.set(at.dir, at.pm)
  }
  // A directory another takes as a `file:` or `link:` dependency installs first.
  const ordered: string[] = []
  const visit = (dir: string, seen: string[]): void => {
    if (ordered.includes(dir) || seen.includes(dir)) return
    for (const dep of s.localDeps?.(dir) ?? []) if (installs.has(dep)) visit(dep, [...seen, dir])
    ordered.push(dir)
  }
  for (const dir of installs.keys()) visit(dir, [])
  for (const dir of ordered) {
    const pm = installs.get(dir)!
    plan.push({ kind: 'cmd', title: `${pm} install (${dir})`, cmd: [pm, 'install'], cwd: join(s.root, dir) })
  }

  plan.push(...planTool(s, 'lefthook'))

  if (s.config?.env) {
    plan.push({
      kind: 'cmd',
      title: 'kit env sync',
      cmd: [...s.self, 'env', 'sync'],
      cwd: s.root,
      env: { KIT_ROOT: s.root },
    })
  }

  for (const [name, t] of Object.entries(s.config?.targets ?? {})) {
    if (!WRANGLER_CONFIGS.some((f) => s.exists(join(t.dir, f)))) continue
    const cwd = join(s.root, t.dir)
    const script = typesScript(s.scripts?.(t.dir))
    const cmd = script
      ? [installDirOf(t.dir, s.exists)?.pm ?? s.pm, 'run', script]
      : s.exec(cwd, 'wrangler', 'types')
    plan.push({ kind: 'cmd', title: `wrangler types (${name})`, cmd, cwd })
  }
  plan.push(...planNative(s))
  if (s.agents) {
    const title = s.agents.hooks ? 'AGENTS.md and the Claude Code hook' : 'AGENTS.md'
    plan.push(
      s.agents.skip
        ? { kind: 'skip', title, reason: s.agents.skip }
        : { kind: 'agents', title, hooks: s.agents.hooks },
    )
  }
  if (s.completion) {
    const { shell, file, rc, skip } = s.completion
    const title = `${shell} completion`
    plan.push(
      skip
        ? { kind: 'skip', title, reason: skip }
        : { kind: 'completion', title, shell, file, ...(rc ? { rc } : {}) },
    )
  }
  return plan
}

/** A scaffold (mise.toml, lefthook.yml), then the tool's own install when the file is or will be there. */
function planTool(s: InitState, name: Scaffold): InitAction[] {
  const { file, alt } = SCAFFOLDS[name]
  const present = [file, ...alt].find((f) => s.exists(f))
  if (!present && !s.accepted.includes(name)) {
    return [{ kind: 'skip', title: file, reason: s.declinedReason ?? 'declined' }]
  }
  const plan: InitAction[] = [
    present
      ? { kind: 'skip', title: file, reason: `${present} exists` }
      : { kind: 'scaffold', title: file, scaffold: name },
  ]
  const { cmd, url } = TOOL_INSTALL[name]
  const title = cmd.join(' ')
  const onPath = (s.which ?? (() => false))(name)
  if (name === 'lefthook' && !s.git) {
    plan.push({ kind: 'skip', title, reason: 'not a git repository' })
  } else if (onPath) {
    plan.push({ kind: 'cmd', title, cmd, cwd: s.root })
  } else if (name === 'lefthook' && s.lefthookDep) {
    plan.push({ kind: 'cmd', title, cmd: s.exec(s.root, 'lefthook', 'install'), cwd: s.root })
  } else {
    const reason = `${name} is not installed; install it (${url}), then run \`${title}\``
    plan.push({ kind: 'skip', title, reason, warn: true })
  }
  return plan
}

function planNative(s: InitState): InitAction[] {
  const plan: InitAction[] = []
  const which = s.which ?? (() => false)
  const gradle = s.config?.gradle
  const init = gradle?.init === undefined ? [] : [gradle.init].flat()
  if (gradle && init.length) {
    const title = `gradle ${init.join(' ')}`
    if (s.jsOnly) plan.push({ kind: 'skip', title, reason: '--js-only' })
    else if (!which('java')) plan.push({ kind: 'skip', title, reason: 'no java on PATH; install a JDK' })
    else if (s.config?.release?.android && !s.androidSdk) {
      plan.push({
        kind: 'skip',
        title,
        reason: `no Android SDK; set ANDROID_HOME, or sdk.dir in ${join(gradle.root, 'local.properties')}`,
      })
    } else {
      const gradlew = s.exists(join(gradle.root, 'gradlew')) ? './gradlew' : 'gradle'
      const cmd = [gradlew, '--console=plain', '-q', ...init]
      plan.push({ kind: 'cmd', title, cmd, cwd: join(s.root, gradle.root) })
    }
  }
  const toolchain = s.config?.toolchain
  if (toolchain) {
    // The wrapper downloads the pinned toolchain (and its JDK) on first use.
    const runs = toolchain.init === undefined ? ['--version'] : [toolchain.init].flat()
    for (const args of runs) {
      const title = `kotlin ${args}`
      if (s.jsOnly) plan.push({ kind: 'skip', title, reason: '--js-only' })
      else if (!s.exists(join(toolchain.root, 'kotlin'))) {
        plan.push({
          kind: 'skip',
          title,
          reason: `no ${join(toolchain.root, 'kotlin')}; check toolchain.root`,
        })
      } else {
        const cmd = ['./kotlin', ...args.split(/\s+/).filter(Boolean)]
        plan.push({ kind: 'cmd', title, cmd, cwd: join(s.root, toolchain.root) })
      }
    }
  }
  // Mobile releases use kit's own Gemfile (D7); otherwise install the app's Gemfile if it has one.
  const kitBundle = !!(s.config?.release?.ios || s.config?.release?.android)
  const gemDir = kitBundle
    ? '.'
    : [gradle?.root ?? toolchain?.root, '.'].find((d) => d !== undefined && s.exists(join(d, 'Gemfile')))
  if (gemDir !== undefined) {
    const title = kitBundle
      ? 'bundle install (kit fastlane)'
      : `bundle install${gemDir === '.' ? '' : ` (${gemDir})`}`
    if (s.jsOnly) plan.push({ kind: 'skip', title, reason: '--js-only' })
    else if (!which('bundle'))
      plan.push({ kind: 'skip', title, reason: 'no bundler on PATH; gem install bundler' })
    else
      plan.push({
        kind: 'cmd',
        title,
        cmd: ['bundle', 'install'],
        cwd: join(s.root, gemDir),
        ...(kitBundle ? { env: s.bundleEnv?.() ?? {} } : {}),
      })
  }
  if (s.platform === 'darwin' && s.config?.release?.ios && !s.jsOnly && !which('xcodebuild')) {
    plan.push({ kind: 'skip', title: 'Xcode', reason: 'no xcodebuild on PATH; install Xcode for iOS builds' })
  }
  return plan
}

/** kit's package root (templates live there), from src/commands or dist/. */
export function kitPackageRoot(from: string = import.meta.dir): string {
  let dir = from
  while (true) {
    const pkg = join(dir, 'package.json')
    if (existsSync(pkg) && JSON.parse(readFileSync(pkg, 'utf8')).name === '@jordond/kit') return dir
    const parent = dirname(dir)
    if (parent === dir) throw new Error('kit package root not found')
    dir = parent
  }
}

function hasAndroidSdk(root: string, config: KitConfig | undefined): boolean {
  if (process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT) return true
  const props = join(root, config?.gradle?.root ?? '.', 'local.properties')
  return existsSync(props) && /^\s*sdk\.dir\s*=/m.test(readFileSync(props, 'utf8'))
}

/** lefthook listed in the root package.json: it is installed with the packages, not on PATH. */
function dependsOnLefthook(root: string): boolean {
  const file = join(root, 'package.json')
  if (!existsSync(file)) return false
  try {
    const pkg = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Record<string, string> | undefined>
    return 'lefthook' in { ...pkg.dependencies, ...pkg.devDependencies }
  } catch {
    return false
  }
}

export function renderTemplate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (m, k: string) => vars[k] ?? m)
}

export default defineCommand({
  description: 'Set up a fresh clone, or a new repo: .env, install, env sync, wrangler types, native deps',
  group: 'Setup',
  args: {
    'js-only': { type: 'boolean', description: 'Skip the Gradle, Kotlin toolchain and bundler steps' },
    template: {
      type: 'string',
      description:
        'New repo: write the kit files first (toolchain: an existing Kotlin toolchain project; gradle)',
    },
    name: { type: 'string', description: 'App name for --template (default: the directory name)' },
    agents: { type: 'boolean', description: 'Write the kit guide for coding agents into AGENTS.md' },
    hooks: {
      type: 'boolean',
      description: '--agents, plus the Claude Code hook that sends ./kotlin and ./gradlew builds through kit',
    },
  },
  examples: [
    'kit init',
    'kit init --dry-run',
    'kit init --yes       # also scaffold mise.toml and lefthook.yml',
    'kit init --js-only   # JS workspace only: no Gradle, no bundle install',
    'kit init --template toolchain   # add kit to a Kotlin toolchain project (kit goes in .kit/)',
    'kit init --template gradle --name MyApp',
  ].join('\n'),
  async run(ctx) {
    const { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } =
      await import('node:fs')
    const { homedir, tmpdir } = await import('node:os')
    const { basename, normalize, relative } = await import('node:path')
    const pc = (await import('picocolors')).default
    const { CONFIG_FILE, installDir, loadConfig, loadConfigFile } = await import('../config/load')
    const { ExitCode, KitError } = await import('../lib/errors')
    const { emitJson } = await import('../lib/log')
    const { detectPackageManager, localDependencies, packageScripts, pmExec } = await import('../lib/pm')
    const { interrupted } = await import('../lib/cleanup')
    const { ProcError, runLines, runPiped } = await import('../lib/proc')
    const { runSteps, summarize } = await import('../lib/steps')
    type Step = Parameters<typeof runSteps>[0][number]
    const { confirm, text } = await import('../lib/prompt')
    const { isToolchainRepo, planScaffold, TEMPLATES } = await import('../lib/scaffold')
    type Template = (typeof TEMPLATES)[number]
    type FileAction = ReturnType<typeof planScaffold>[number]

    const root = ctx.root ?? process.cwd()
    const onDisk = (p: string) => existsSync(join(root, p))
    const say = !ctx.flags.json

    // ---- new repo: which template, if any ------------------------------------------------------
    const wanted = ctx.args.template
    if (wanted !== undefined && !TEMPLATES.includes(wanted as Template)) {
      throw new KitError(
        `Unknown template "${wanted}"`,
        `Use one of: ${TEMPLATES.join(', ')}`,
        ExitCode.usage,
      )
    }
    if (wanted !== undefined && ctx.root) {
      throw new KitError(
        `${relative(process.cwd(), ctx.root) || '.'} already has a ${CONFIG_FILE}`,
        'Run `kit init` without --template to set this clone up',
        ExitCode.usage,
      )
    }
    let template = wanted as Template | undefined
    const toolchainRepo = isToolchainRepo(onDisk)
    if (template === 'toolchain' && !toolchainRepo) {
      throw new KitError(
        'No Kotlin toolchain project here (a `kotlin` wrapper and project.yaml)',
        'Create one first (https://kotlin-toolchain.org), then re-run in its root',
        ExitCode.config,
      )
    }
    if (!ctx.root && !template) {
      if (toolchainRepo) {
        const ask = 'Kotlin toolchain project without kit. Add kit (.kit/, CI workflows, hooks)?'
        if (ctx.flags.yes || ctx.flags.dryRun) template = 'toolchain'
        else if (ctx.flags.interactive) {
          if (await confirm(ctx.flags, ask, { initial: true })) template = 'toolchain'
        } else if (say) {
          ctx.log.warn('Kotlin toolchain project without kit: re-run with `--template toolchain`')
        }
      } else if (say) {
        ctx.log.dim(`no ${CONFIG_FILE} here: \`kit init --template gradle\` scaffolds a new repo`)
      }
    }

    // ---- new repo: the files -------------------------------------------------------------------
    let config = ctx.config
    let scaffold: FileAction[] = []
    if (template) {
      const { tagSha, usesRef } = await import('../lib/kitref')
      let name = typeof ctx.args.name === 'string' && ctx.args.name ? ctx.args.name : basename(root)
      if (ctx.args.name === undefined && ctx.flags.interactive && !ctx.flags.yes && !ctx.flags.dryRun) {
        name = (await text(ctx.flags, 'App name', { initial: name })).trim() || name
      }
      // The name lands in TS, Kotlin, YAML and JSON strings.
      if (!/^[\w][\w .-]*$/.test(name)) {
        throw new KitError(
          `"${name}" cannot be the app name`,
          'Pass --name with letters, digits, spaces, dots, dashes or underscores',
          ExitCode.usage,
        )
      }
      const sha = await tagSha(pkg.version)
      if (!sha && say) {
        ctx.log.warn(`v${pkg.version} not found on GitHub: workflows pin the tag, not a commit`)
        ctx.log.dim('  › run `kit upgrade` once it is released to pin the SHA')
      }
      const dir = join(kitPackageRoot(), 'templates', template)
      const files: Record<string, string> = {}
      for (const rel of new Bun.Glob('**/*').scanSync({ cwd: dir, onlyFiles: true, dot: true })) {
        // mise.toml goes through the mise scaffold below, which also honours an existing .mise.toml.
        if (rel !== SCAFFOLDS.mise.template) files[rel] = readFileSync(join(dir, rel), 'utf8')
      }
      scaffold = planScaffold({
        template,
        name,
        kitVersion: pkg.version,
        kitRef: usesRef(pkg.version, sha),
        zod: pkg.peerDependencies.zod,
        bunTypes: pkg.devDependencies['@types/bun'],
        files,
        read: (p) => (onDisk(p) ? readFileSync(join(root, p), 'utf8') : undefined),
        list: (d) =>
          onDisk(d)
            ? [...new Bun.Glob('**/*').scanSync({ cwd: join(root, d), onlyFiles: true })]
                .filter((f) => !/(^|\/)(build|node_modules)\//.test(f))
                .map((f) => join(d, f))
            : [],
      })
      const configAction = scaffold.find((a) => basename(a.path) === CONFIG_FILE)
      if (ctx.flags.dryRun && configAction?.kind === 'write') {
        // Nothing is written on a dry run; validate and plan from a throwaway copy.
        const tmp = mkdtempSync(join(tmpdir(), 'kit-init-'))
        try {
          writeFileSync(join(tmp, CONFIG_FILE), configAction.content)
          config = await loadConfigFile(join(tmp, CONFIG_FILE), configAction.path)
        } finally {
          rmSync(tmp, { recursive: true, force: true })
        }
      }
    }
    const planned = new Set(scaffold.filter((a) => a.kind !== 'skip').map((a) => normalize(a.path)))
    const exists = (p: string) => planned.has(normalize(p)) || onDisk(p)

    const describe = (a: FileAction) =>
      a.kind === 'write' ? `write ${a.path}` : a.kind === 'edit' ? `edit ${a.path}  ${pc.dim(a.note)}` : ''
    const results: { title: string; ok: boolean; skipped?: string; ms?: number }[] = []
    const started = performance.now()
    if (!ctx.flags.dryRun) {
      for (const a of scaffold) {
        if (a.kind === 'skip') {
          if (say) ctx.log.dim(`- ${a.path}  ${a.reason}`)
          results.push({ title: a.path, ok: true, skipped: a.reason })
          continue
        }
        if (say) ctx.log.step(describe(a))
        mkdirSync(join(root, a.path, '..'), { recursive: true })
        writeFileSync(join(root, a.path), a.content)
        results.push({ title: a.path, ok: true })
      }
      if (template) config = await loadConfig(root)
    }

    // ---- the clone setup -----------------------------------------------------------------------
    const pm = detectPackageManager(root, root)
    const missing = (Object.keys(SCAFFOLDS) as Scaffold[]).filter((n) =>
      [SCAFFOLDS[n].file, ...SCAFFOLDS[n].alt].every((f) => !exists(f)),
    )

    // Answers first, before anything runs. A template includes both scaffolds.
    const accepted: Scaffold[] = []
    let declinedReason: string | undefined
    if (ctx.flags.yes || template) accepted.push(...missing)
    else if (!ctx.flags.interactive) declinedReason = 'no terminal; re-run with --yes to add it'
    else if (ctx.flags.dryRun) declinedReason = 'would ask'
    else {
      for (const n of missing) {
        if (await confirm(ctx.flags, `Add ${SCAFFOLDS[n].file}?`, { initial: true })) accepted.push(n)
      }
    }

    // Shell completion lives in the home dir, so it is asked for, and never touched in CI.
    const { completionInstalled, completionTargets, rcSnippet, shellOf } = await import('../lib/completion')
    let completion: CompletionState | undefined
    const shell = shellOf(process.env.SHELL)
    if (shell && !ctx.flags.ci) {
      const home = homedir()
      const targets = completionTargets(shell, process.env, home, process.platform)
      const tilde = (f: string) => (f.startsWith(`${home}/`) ? `~/${relative(home, f)}` : f)
      const shown = tilde(targets.rc ?? targets.script)
      const current = targets.rc
        ? existsSync(targets.rc)
          ? readFileSync(targets.rc, 'utf8')
          : undefined
        : existsSync(targets.script)
          ? ''
          : undefined
      let skip: string | undefined
      if (completionInstalled(current, !!targets.rc)) skip = `already in ${shown}`
      else if (!Bun.which('kit')) skip = 'kit is not on PATH; bun add -g @jordond/kit, then re-run'
      else if (ctx.flags.dryRun && !ctx.flags.yes) skip = 'would ask'
      else if (!ctx.flags.yes && !ctx.flags.interactive) skip = 'no terminal; re-run with --yes to install it'
      else if (
        !(await confirm(ctx.flags, `Install kit completion for ${shell} (${shown})?`, { initial: true }))
      )
        skip = 'declined'
      completion = { shell, file: targets.script, rc: targets.rc, skip }
    }

    // The agent guide is opt-in: --agents or --hooks, a yes to the question, or a repo that has it already.
    const { AGENTS_FILE, agentPlan, applyAgents, currentBlock } = await import('../lib/agents')
    const hooks = ctx.args.hooks === true
    let agents: InitState['agents']
    if (config) {
      const has =
        onDisk(AGENTS_FILE) && currentBlock(readFileSync(join(root, AGENTS_FILE), 'utf8')) !== undefined
      let skip: string | undefined
      if (agentPlan(root, config, hooks || 'keep').every((a) => a.kind === 'skip')) skip = 'up to date'
      else if (ctx.args.agents === true || hooks || has) skip = undefined
      else if (ctx.flags.yes || !ctx.flags.interactive)
        skip = 'opt-in; pass --agents, or run `kit agents sync`'
      else if (ctx.flags.dryRun) skip = 'would ask'
      else if (
        !(await confirm(ctx.flags, 'Add the kit guide for coding agents to AGENTS.md?', { initial: false }))
      )
        skip = 'declined'
      agents = { hooks, skip }
    }

    const { bundleEnv } = await import('../lib/fastlane')
    const self = [process.execPath, '--no-env-file', process.argv[1]!]
    const plan = planInit({
      root,
      config,
      exists,
      pm,
      accepted,
      declinedReason,
      self,
      exec: (cwd, bin, ...args) => pmExec(detectPackageManager(cwd, root), bin, ...args),
      scripts: (dir) => packageScripts(join(root, dir)),
      localDeps: (dir) => localDependencies(root, dir),
      which: (bin) => Bun.which(bin) !== null,
      git:
        Bun.which('git') !== null &&
        (await runPiped(['git', 'rev-parse', '--is-inside-work-tree'], { cwd: root })).stdout.trim() ===
          'true',
      lefthookDep: dependsOnLefthook(root),
      androidSdk: hasAndroidSdk(root, config),
      platform: process.platform,
      bundleEnv,
      jsOnly: ctx.args['js-only'] === true,
      completion,
      agents,
    })

    const where = (cwd: string) => relative(root, cwd) || '.'
    if (ctx.flags.dryRun) {
      if (ctx.flags.json) {
        emitJson({
          ...(template
            ? {
                template,
                files: scaffold.map((a) =>
                  a.kind === 'skip'
                    ? a
                    : { kind: a.kind, path: a.path, ...(a.kind === 'edit' ? { note: a.note } : {}) },
                ),
              }
            : {}),
          plan: plan.map((a) =>
            a.kind === 'cmd' ? { kind: a.kind, title: a.title, cmd: a.cmd, cwd: where(a.cwd) } : a,
          ),
        })
        return
      }
      for (const a of scaffold) {
        if (a.kind === 'skip') ctx.log.dim(`- ${a.path}  ${a.reason}`)
        else ctx.log.step(describe(a))
      }
      for (const a of plan) {
        if (a.kind === 'skip' && a.warn) ctx.log.warn(`${a.title}  ${a.reason}`)
        else if (a.kind === 'skip') ctx.log.dim(`- ${a.title}  ${a.reason}`)
        else if (a.kind === 'cmd')
          ctx.log.step(`${a.title}  ${pc.dim(`${where(a.cwd)} $ ${a.cmd.join(' ')}`)}`)
        else if (a.kind === 'completion') ctx.log.step(`${a.title}  ${pc.dim(a.rc ?? a.file)}`)
        else if (a.kind === 'agents' || a.kind === 'kit-tsconfig') ctx.log.step(`write ${a.title}`)
        else ctx.log.step(a.kind === 'scaffold' ? `write ${a.title}` : `create ${a.title}`)
      }
      return
    }

    // Every step is one row of the tree: a spinner while it runs, its command's tail under it.
    const toolchain = !!config?.toolchain || toolchainRepo
    const warnings: string[] = []
    const notes: string[] = []
    const apply = async (a: Exclude<InitAction, { kind: 'skip' }>, update: (line: string) => void) => {
      if (a.kind === 'env-file') {
        // Secrets go in here: owner-only from creation, never the example's (usually 0644) mode.
        const dotenv = join(root, '.env')
        writeFileSync(dotenv, readFileSync(join(root, '.env.example')), { mode: 0o600 })
        chmodSync(dotenv, 0o600)
        notes.push('.env: fill in the values, then run `kit doctor`')
      } else if (a.kind === 'scaffold') {
        const file = join(kitPackageRoot(), 'templates', scaffoldTemplate(a.scaffold, toolchain))
        const dir = installDir(root)
        const vars = { bun: Bun.version, kit: hookKit(dir), kitGuard: hookGuard(dir) }
        writeFileSync(
          join(root, SCAFFOLDS[a.scaffold].file),
          renderTemplate(readFileSync(file, 'utf8'), vars),
        )
      } else if (a.kind === 'kit-tsconfig') {
        writeFileSync(join(root, KIT_TSCONFIG_PATH), KIT_TSCONFIG_FILE)
      } else if (a.kind === 'agents') {
        if (!config) throw new Error(`no ${CONFIG_FILE}`)
        applyAgents(root, agentPlan(root, config, a.hooks || 'keep'))
      } else if (a.kind === 'completion') {
        // A static script: no kit process (and no repo config) runs when a shell starts.
        const cmd = [...self, 'completion', a.shell]
        const script = await runPiped(cmd, { cwd: homedir() })
        if (script.code !== 0 || script.stdout.trim() === '') {
          throw new ProcError(cmd, script.code, script.stderr)
        }
        mkdirSync(join(a.file, '..'), { recursive: true })
        writeFileSync(a.file, script.stdout)
        if (a.rc) {
          const rc = existsSync(a.rc) ? readFileSync(a.rc, 'utf8') : ''
          const lead = rc === '' || rc.endsWith('\n') ? '' : '\n'
          appendFileSync(a.rc, `${lead}${rc === '' ? '' : '\n'}${rcSnippet(a.shell, a.file)}`)
        }
        notes.push(`${a.title}: open a new shell to use it`)
      } else {
        const { code, output } = await runLines(a.cmd, { cwd: a.cwd, env: a.env, onLine: update })
        if (code !== 0) throw new ProcError(a.cmd, code, output)
      }
    }
    const steps: Step[] = plan.map((a) => {
      if (a.kind === 'skip') {
        results.push({ title: a.title, ok: true, skipped: a.reason })
        if (a.warn) warnings.push(`${a.title} skipped: ${a.reason}`)
        return { title: a.title, skip: a.reason, task: () => {} }
      }
      // Not ok until it has run: an interrupted init reports the steps it never reached.
      const entry: (typeof results)[number] = { title: a.title, ok: false }
      results.push(entry)
      return {
        title: a.title,
        task: async (update) => {
          const stepStarted = performance.now()
          try {
            await apply(a, update)
            entry.ok = true
          } finally {
            entry.ms = Math.round(performance.now() - stepStarted)
          }
        },
      }
    })
    const ran = await runSteps(steps, ctx.flags)
    if (say) {
      if (!ctx.flags.quiet) ctx.log.info('')
      for (const w of warnings) ctx.log.warn(w)
      for (const n of notes) ctx.log.dim(`  ${n}`)
    }

    const failed = ran.some((r) => !r.ok) || interrupted()
    if (ctx.flags.json) {
      emitJson({
        ok: !failed,
        ...(template ? { template } : {}),
        steps: results,
        ms: Math.round(performance.now() - started),
      })
      if (failed) process.exitCode = interrupted() ? 130 : 1
    } else if (failed) {
      process.exitCode = summarize('init', ran, started, 'fix the failed steps, then re-run `kit init`')
    } else {
      const secs = ((performance.now() - started) / 1000).toFixed(1)
      ctx.log.success(`init complete ${pc.dim(`(${secs}s)`)}`)
    }
  },
})
