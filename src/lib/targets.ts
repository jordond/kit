import { existsSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { CommandValue, Kind, KitConfig, TargetConfig, Verb } from '../config/schema'
import { ExitCode, KitError } from './errors'
import { ignoredPaths } from './git'
import { log } from './log'
import { isKitTarget, kitTargetCommands, kitTargetOwns } from './kit-target'
import { MAESTRO_GROUP, maestroLintGroup } from './maestro/lint'
import {
  detectPackageManager,
  localDependencies,
  missingInstall,
  type PackageManager,
  packageScripts,
  pmExec,
  runScript,
} from './pm'
import { currentHost, type Host, type Skipped, dropUnrunnable } from './gradle-tests'
import { kitArgv, shell } from './proc'
import { gradleCommand, gradleScopedTasks, HOST_TEST_TASK } from './gradle-plan'
import { releaseAndroidModule, resolveModule } from './module'
import { KIT_PACKAGE } from './kitref'
import { workspaceDependencyDirs } from './workspace-deps'

/**
 * Targets and kinds (PLAN §6.4). A kind maps verbs to default commands; any verb on any target can
 * be overridden in config with a command string, a list, or `false`. Repo-wide steps live under
 * `workspace`. This module only plans; running is `steps.ts`.
 */

export const WORKSPACE = 'workspace'
/** The group of package installs a run starts with when node_modules is missing. */
export const INSTALL = 'install'
/** The group of kit commands (`targets.<t>.<verb>.before`) that run before the targets. */
export const BEFORE = 'before'

export interface PlannedCommand {
  title: string
  cmd: string[]
  cwd: string
  env?: Record<string, string>
  /** Child-output lines to drop (`targets.<t>.<verb>.mute`). */
  mute?: RegExp
}

export interface PlannedGroup {
  /** Target name, or `workspace`. */
  title: string
  commands: PlannedCommand[]
}

export interface PlanOptions {
  /** Target names from argv; empty means all. `workspace` may be named. */
  targets?: string[]
  /** Appended to every command (`kit test api -- --watch`). */
  extra?: string[]
  /** `--env` for dev and deploy. */
  env?: string
  /**
   * Staged files (repo-relative). Workspace commands get them appended; targets with none under
   * their `dir` or `paths` are skipped. A staged file no target owns selects no target.
   */
  staged?: string[]
  /**
   * `--affected`: changed files (repo-relative). Only selects: targets no changed file affects are
   * skipped, and nothing changed plans nothing. No file list reaches the tools.
   */
  affected?: string[]
  /** Gradle and kotlin targets build the release artifact instead. */
  release?: 'aab' | 'apk'
  /** `--yes`, passed on to the kit commands of `before`. */
  yes?: boolean
  /**
   * `--module`: modules of the native build, for `build` and `test` on gradle and kotlin targets.
   * With this or `platforms` set, those targets run the kind's command and skip a config override.
   */
  modules?: string[]
  /** `--platform`: platforms of the native build (`jvm`, `android`, `iosSimulatorArm64`). */
  platforms?: string[]
  /** Host the plan runs on; the machine by default. Apple test tasks are dropped off macOS. */
  host?: Host
  /** Collects the configured test tasks left out because the host cannot run them. */
  skipped?: Skipped[]
}

/** Kinds that take `--module` and `--platform`. */
const NATIVE_KINDS: readonly Kind[] = ['gradle', 'kotlin']

const isScoped = (opts: PlanOptions): boolean => !!(opts.modules?.length || opts.platforms?.length)

/**
 * Targets a `--module` or `--platform` run covers: the named ones, which must be gradle or kotlin,
 * or every gradle and kotlin target when none is named. Unknown names are left to `selectTargets`.
 */
export function nativeTargets(config: KitConfig, names: string[] = []): string[] {
  const native = Object.entries(config.targets)
    .filter(([, t]) => NATIVE_KINDS.includes(t.kind))
    .map(([n]) => n)
  if (!names.length) {
    if (native.length) return native
    throw new KitError(
      '--module and --platform need a gradle or kotlin target',
      'kit.config.ts has none; other kinds have no modules or platforms',
      ExitCode.usage,
    )
  }
  const wrong = names.filter((n) => n === WORKSPACE || (config.targets[n] && !native.includes(n)))
  if (wrong.length) {
    throw new KitError(
      `--module and --platform are for gradle and kotlin targets, not ${wrong.join(', ')}`,
      native.length ? `Targets that take them: ${native.join(', ')}` : undefined,
      ExitCode.usage,
    )
  }
  return names
}

/** `-m <name>` and `-p <platform>` arguments of a `--module` / `--platform` run, for `./kotlin`. */
function kotlinScopedArgs(c: Ctx): string[] {
  const modules = (c.opts.modules ?? []).map((m) =>
    resolveModule(c.root, c.config, m, '--module', 'toolchain'),
  )
  return [...modules.flatMap((m) => ['-m', m.name]), ...(c.opts.platforms ?? []).flatMap((p) => ['-p', p])]
}

/** Verbs that run the workspace `prepare` commands first. */
const PREPARES: readonly Verb[] = ['lint', 'typecheck', 'test', 'build']
/** Kinds whose targets pull in the workspace when named. */
const JS_KINDS: readonly Kind[] = ['worker', 'vite', 'astro', 'package', 'custom']

/**
 * Directories `dir` depends on by `link:`, `file:` or a relative path, deepest first: they are
 * installed ahead of the target that builds against them.
 */
function localDependencyDirs(root: string, dir: string, seen = new Set<string>()): string[] {
  const out: string[] = []
  for (const rel of localDependencies(root, relative(root, dir) || '.', true)) {
    const abs = resolve(root, rel)
    if (seen.has(abs) || abs === dir || !existsSync(join(abs, 'package.json'))) continue
    seen.add(abs)
    out.push(...localDependencyDirs(root, abs, seen), abs)
  }
  return out
}

/**
 * `<pm> install` for the JS targets in `names` (and the repo root with `workspace`) whose
 * node_modules is missing: a fresh clone runs without a manual install. One command per install
 * root; undefined when everything is installed.
 */
export function installGroup(
  root: string,
  config: KitConfig,
  names: string[],
  workspace = false,
): PlannedGroup | undefined {
  const dirs = [
    ...(workspace ? [root] : []),
    ...names
      .map((n) => config.targets[n])
      .filter((t): t is TargetConfig => !!t && JS_KINDS.includes(t.kind))
      .flatMap((t) => [...localDependencyDirs(root, resolve(root, t.dir)), resolve(root, t.dir)]),
  ]
  const commands = new Map<string, PlannedCommand>()
  for (const dir of dirs) {
    const install = missingInstall(dir, root)
    if (!install || commands.has(install.cwd)) continue
    const where = relative(root, install.cwd)
    commands.set(install.cwd, {
      title: `${install.cmd.join(' ')}${where ? ` (${where})` : ''}`,
      cmd: install.cmd,
      cwd: install.cwd,
    })
  }
  return commands.size ? { title: INSTALL, commands: [...commands.values()] } : undefined
}

export interface Selection {
  targets: [string, TargetConfig][]
  workspace: boolean
}

/** Validate target names against config. Unknown names are a usage error with a suggestion. */
export function selectTargets(config: KitConfig, names: string[] = [], lint = false): Selection {
  const all = Object.entries(config.targets)
  if (!names.length) return { targets: all, workspace: true }
  // `kit lint maestro` checks the flow files: a name only lint has, and only with a maestro block.
  const known = new Set([
    WORKSPACE,
    ...all.map(([n]) => n),
    ...(lint && config.maestro ? [MAESTRO_GROUP] : []),
  ])
  for (const n of names) {
    if (!known.has(n)) {
      const guess = suggest(n, [...known])
      throw new KitError(
        `Unknown target "${n}".${guess ? ` Did you mean "${guess}"?` : ''}`,
        `Targets: ${[...known].join(', ')}`,
        ExitCode.usage,
      )
    }
  }
  const targets = all.filter(([n]) => names.includes(n))
  const workspace = names.includes(WORKSPACE) || targets.some(([, t]) => JS_KINDS.includes(t.kind))
  return { targets, workspace }
}

interface Ctx {
  root: string
  config: KitConfig
  opts: PlanOptions
}

const list = (v: string | string[]): string[] => (Array.isArray(v) ? v : [v])

/** A Gradle task name (`spotlessCheck`, `:shared:test`) rather than a shell command. */
export const isGradleTask = (s: string): boolean => /^:?[A-Za-z][\w.-]*(:[A-Za-z][\w.-]*)*$/.test(s)

/** `./kotlin <args>` in the toolchain root (else the target dir). */
function kotlinCommand(c: Ctx, target: TargetConfig, args: string[]): PlannedCommand {
  const cwd = resolve(c.root, c.config.toolchain?.root ?? target.dir)
  const extra = c.opts.extra ?? []
  return { title: `kotlin ${args.join(' ')}`, cmd: ['./kotlin', ...args, ...extra], cwd }
}

/** What `ktlint` checks with no staged list: every Kotlin file outside build output and node_modules. */
export const KTLINT_PATTERNS = ['**/*.kt', '**/*.kts', '!**/build/**', '!**/node_modules/**']

/**
 * `KTLINT_PATTERNS` minus what git ignores (`ignored`: paths relative to ktlint's dir, a dir ending
 * with `/`): ktlint does not read `.gitignore`, so a scratch project in an ignored dir would be linted.
 */
export function ktlintPatterns(ignored: string[]): string[] {
  const covered = /(^|\/)(build|node_modules)\//
  const skip = ignored
    .filter((p) => !covered.test(p) && (p.endsWith('/') || /\.kts?$/.test(p)))
    .map((p) => (p.endsWith('/') ? `!${p}**` : `!${p}`))
  return [...KTLINT_PATTERNS, ...skip]
}

/**
 * `ktlint` (lint) or `ktlint -F` (format) in the toolchain root: the Kotlin toolchain has no
 * linter of its own. With `--staged`, only the staged Kotlin files under that dir; none = no command.
 */
function ktlintCommand(c: Ctx, target: TargetConfig, fix: boolean): PlannedCommand[] {
  const cwd = resolve(c.root, c.config.toolchain?.root ?? target.dir)
  let files: string[]
  if (!c.opts.staged) files = ktlintPatterns(ignoredPaths(cwd))
  else {
    files = c.opts.staged
      .filter((f) => /\.kts?$/.test(f))
      .map((f) => relative(cwd, resolve(c.root, f)))
      .filter((f) => !f.startsWith('..'))
    if (!files.length) return []
  }
  const flags = ['--relative', ...(fix ? ['-F'] : [])]
  return [
    {
      title: fix ? 'ktlint -F' : 'ktlint',
      cmd: ['ktlint', ...flags, ...files, ...(c.opts.extra ?? [])],
      cwd,
    },
  ]
}

/** Config value → commands. Strings run through `sh -c`; on gradle targets task names run through gradlew. */
function fromValue(c: Ctx, value: string | string[], cwd: string, target?: TargetConfig): PlannedCommand[] {
  const items = list(value)
  const extra = c.opts.extra ?? []
  if (target?.kind === 'gradle' && items.every(isGradleTask)) return [gradleCommand(c, target, items)]
  return items.map((s) =>
    target?.kind === 'gradle' && isGradleTask(s)
      ? gradleCommand(c, target, [s])
      : { title: s, cmd: shell(s, extra), cwd },
  )
}

function script(c: Ctx, dir: string, pm: PackageManager, name: string): PlannedCommand[] {
  // A workspace command for the verb already covers every target: no script-first default.
  if (SCRIPT_VERBS.includes(name as Verb) && workspaceCovers(c, name as Verb)) return []
  // A package script takes no file list: under --staged it would run (and rewrite) the whole target.
  if ((name === 'lint' || name === 'format') && c.opts.staged) return []
  const scripts = packageScripts(dir)
  if (!scripts?.[name]) return []
  const extra = c.opts.extra ?? []
  return [{ title: `${pm} run ${name}`, cmd: [...runScript(pm, name), ...extra], cwd: dir }]
}

function bin(c: Ctx, dir: string, pm: PackageManager, ...args: string[]): PlannedCommand[] {
  const cmd = [...pmExec(pm, ...(args as [string, ...string[]])), ...(c.opts.extra ?? [])]
  return [{ title: args.join(' '), cmd, cwd: dir }]
}

/** Verbs a JS kind runs through the package script of the same name, when the target has one. */
const SCRIPT_VERBS: readonly Verb[] = ['lint', 'format', 'typecheck', 'test']

/** `workspace.<verb>` is set: the repo-wide command runs the verb for every target. */
function workspaceCovers(c: Ctx, verb: Verb): boolean {
  const value = c.config.workspace?.[verb]
  if (value === undefined || value === false) return false
  // `{ run, files }` is a tool for some files, not for every target.
  return !workspaceFilesOf(value)
}

type WorkspaceValue = NonNullable<NonNullable<KitConfig['workspace']>[Verb]>

/** `files` of a `{ run, files }` workspace value. */
function workspaceFilesOf(value: WorkspaceValue): string[] | undefined {
  return typeof value === 'object' && !Array.isArray(value) ? value.files : undefined
}

/** Default commands of a kind for a verb. `undefined` when the kind has none. */
function kindDefault(c: Ctx, name: string, t: TargetConfig, verb: Verb): PlannedCommand[] | undefined {
  const dir = resolve(c.root, t.dir)
  const pm = detectPackageManager(dir, c.root)
  const env = c.opts.env
  switch (t.kind) {
    case 'gradle': {
      const release = releaseAndroidModule(c.root, c.config, 'gradle')
      if (verb === 'build' && c.opts.release) {
        if (!release) {
          throw new KitError(
            'A release build needs release.android.module in kit.config.ts',
            "e.g. release: { android: { module: ':android', packageName: '…' } }",
            ExitCode.config,
          )
        }
        return [
          gradleCommand(c, t, [
            `${release.name}:${c.opts.release === 'aab' ? 'bundleRelease' : 'assembleRelease'}`,
          ]),
        ]
      }
      if ((verb === 'build' || verb === 'test') && isScoped(c.opts)) {
        return [gradleCommand(c, t, gradleScopedTasks(c, verb))]
      }
      const task = { lint: 'spotlessCheck', format: 'spotlessApply', test: HOST_TEST_TASK, build: 'build' }[
        verb as string
      ]
      return task ? [gradleCommand(c, t, [task])] : undefined
    }
    case 'kotlin': {
      if (verb === 'build' && c.opts.release) {
        const module = releaseAndroidModule(c.root, c.config, 'toolchain')
        if (c.opts.release === 'apk') {
          throw new KitError(
            'The Kotlin toolchain packages Android releases as an AAB only',
            `Use \`kit build ${name} --release\``,
            ExitCode.usage,
          )
        }
        if (!module) {
          throw new KitError(
            'A release build needs release.android.module in kit.config.ts',
            "e.g. release: { android: { module: 'mobile/android', packageName: '…' } }",
            ExitCode.config,
          )
        }
        return [kotlinCommand(c, t, ['package', '-m', module.name])]
      }
      if (verb === 'lint' || verb === 'format') return ktlintCommand(c, t, verb === 'format')
      const args = { test: ['test'], build: ['build'] }[verb as string]
      return args ? [kotlinCommand(c, t, [...args, ...kotlinScopedArgs(c)])] : undefined
    }
    case 'worker':
      if (SCRIPT_VERBS.includes(verb)) return script(c, dir, pm, verb)
      if (verb === 'build') return bin(c, dir, pm, 'wrangler', 'deploy', '--dry-run')
      if (verb === 'dev') return bin(c, dir, pm, 'wrangler', 'dev', ...(env ? ['--env', env] : []))
      if (verb === 'deploy') return bin(c, dir, pm, 'wrangler', 'deploy', ...(env ? ['--env', env] : []))
      return undefined
    case 'vite':
      if (SCRIPT_VERBS.includes(verb) || verb === 'build' || verb === 'dev' || verb === 'deploy')
        return script(c, dir, pm, verb)
      return undefined
    case 'astro':
      if (verb === 'typecheck') {
        // `astro check` is the type check: the script, else nothing when the workspace type-checks
        // every target, else the binary. (It takes no file list, so --staged runs it whole.)
        const own = script(c, dir, pm, 'typecheck')
        const owned = !!packageScripts(dir)?.typecheck
        return own.length || owned || workspaceCovers(c, 'typecheck')
          ? own
          : bin(c, dir, pm, 'astro', 'check')
      }
      if (SCRIPT_VERBS.includes(verb) || verb === 'build' || verb === 'dev') return script(c, dir, pm, verb)
      if (verb === 'deploy') return script(c, dir, pm, env ? `deploy:${env}` : 'deploy')
      return undefined
    case 'docker': {
      const image = `${c.config.name}-${name}`.toLowerCase().replace(/[^a-z0-9_.-]/g, '-')
      if (verb === 'build')
        return [{ title: `docker build ${image}`, cmd: ['docker', 'build', '-t', image, '.'], cwd: dir }]
      if (verb === 'dev')
        return [{ title: `docker run ${image}`, cmd: ['docker', 'run', '--rm', '-it', image], cwd: dir }]
      return undefined
    }
    case 'package':
      return SCRIPT_VERBS.includes(verb) || verb === 'build' ? script(c, dir, pm, verb) : undefined
    case 'custom':
      return undefined
  }
}

/** What a target's config says about one verb, whichever form it is written in. */
export interface VerbSpec {
  /** Command override; undefined = the kind's default, false = the verb is off. */
  run?: CommandValue
  /** kit commands (without the `kit` prefix) run first. */
  before: string[]
  mute?: RegExp
  /** `build` only: command of a `--release` / `--apk` build. */
  release?: string | string[]
  /** `dev` only: shell commands started before `run`, in the target dir. */
  watch?: string[]
  /** `dev` only: what shows `watch` has produced what `run` needs; `timeout` in seconds. */
  ready?: { file?: string; line?: string; timeout?: number }
}

/** One regex out of `mute` sources: a list matches any of them. */
export function muteRegExp(source: string | string[]): RegExp {
  const all = list(source)
  return new RegExp(all.length === 1 ? all[0]! : all.map((s) => `(?:${s})`).join('|'))
}

/** The verb's config as `{ run, before, mute, release }`: a string, list or `false` is just `run`. */
export function verbSpec(t: TargetConfig, verb: Verb): VerbSpec {
  const v = t[verb]
  if (v === undefined || typeof v === 'string' || Array.isArray(v) || v === false) {
    return { run: v, before: [] }
  }
  return {
    run: v.run,
    before: v.before ?? [],
    mute: v.mute === undefined ? undefined : muteRegExp(v.mute),
    release: 'release' in v ? v.release : undefined,
    watch: 'watch' in v && v.watch !== undefined ? list(v.watch) : undefined,
    ready: 'ready' in v ? v.ready : undefined,
  }
}

/** `before` entries of a target's verb as argv (`'env sync'` → `['env', 'sync']`). */
export function beforeCommands(config: KitConfig, name: string, verb: Verb): string[][] {
  const t = config.targets[name]
  return (t ? verbSpec(t, verb).before : []).map((s) => s.trim().split(/\s+/))
}

/**
 * The `before` steps of `verbs` over `names`, each distinct kit command once, in target order: one
 * run ahead of the verb however many targets declare it.
 */
export function beforeSteps(
  config: KitConfig,
  names: string[],
  verbs: Verb[],
  yes = false,
): PlannedCommand[] {
  const seen = new Set<string>()
  const out: PlannedCommand[] = []
  for (const name of names) {
    for (const verb of verbs) {
      for (const args of beforeCommands(config, name, verb)) {
        const key = args.join(' ')
        if (seen.has(key)) continue
        seen.add(key)
        out.push({ title: `kit ${key}`, cmd: kitArgv(...args, ...(yes ? ['--yes'] : [])), cwd: '' })
      }
    }
  }
  return out
}

/** Commands for one target and verb. `undefined` = the target doesn't support the verb. */
export function targetCommands(
  root: string,
  config: KitConfig,
  name: string,
  verb: Verb,
  opts: PlanOptions = {},
): PlannedCommand[] | undefined {
  const t = config.targets[name]
  if (!t) throw new KitError(`Unknown target "${name}"`, undefined, ExitCode.usage)
  const c: Ctx = { root, config, opts }
  // The built-in `kit` target has no config behind it: its commands come from what `.kit/` holds.
  if (isKitTarget(t)) {
    const builtin = kitTargetCommands(root, verb, opts.extra)
    return builtin.length ? builtin : undefined
  }
  // A module or platform is a question for the build tool: an override command can't take it.
  const scoped = isScoped(opts) && NATIVE_KINDS.includes(t.kind) && (verb === 'build' || verb === 'test')
  const spec = verbSpec(t, verb)
  // A release build is the kind's, whatever the debug `build` says, unless `build.release` names one.
  const releasing = !!opts.release && verb === 'build' && NATIVE_KINDS.includes(t.kind)
  // `build: false` turns the target's build off, release builds included.
  if (releasing && spec.run === false) return undefined
  let value = scoped ? undefined : releasing ? spec.release : spec.run
  if (value === false) return undefined
  // A configured list of Gradle tasks keeps only what this host can run (Apple targets off macOS).
  if (value !== undefined && t.kind === 'gradle' && verb === 'test') {
    const kept = dropUnrunnable(list(value), opts.host ?? currentHost(), name, opts.skipped)
    if (!kept.length) return undefined
    value = kept
  }
  const cmds =
    value !== undefined ? fromValue(c, value, resolve(root, t.dir), t) : kindDefault(c, name, t, verb)
  if (!cmds?.length) return undefined
  // A debug-only override (`:android:assembleDebug`) is what --release is meant to skip: no warning.
  const debugOnly =
    spec.run !== undefined &&
    spec.run !== false &&
    list(spec.run).every((task) => /^:?[\w:-]*Debug$/.test(task.trim()))
  if (releasing && !scoped && spec.release === undefined && spec.run !== undefined && !debugOnly) {
    log.warn(
      `${name}: --release runs ${cmds.map((x) => x.title).join(', ')}, not targets.${name}.build; set build.release to change it`,
    )
  }
  if (opts.env) for (const cmd of cmds) cmd.env = { ...cmd.env, KIT_ENV: opts.env }
  if (spec.mute) for (const cmd of cmds) cmd.mute = spec.mute
  return cmds
}

function workspaceCommands(c: Ctx, verb: Verb | 'prepare'): PlannedCommand[] {
  const value = c.config.workspace?.[verb]
  if (value === undefined || value === false) return []
  const run = typeof value === 'object' && !Array.isArray(value) ? value.run : value
  if (verb === 'prepare') return list(run).map((s) => ({ title: s, cmd: shell(s), cwd: c.root }))
  const files = workspaceFilesOf(value)
  let staged = (verb === 'lint' || verb === 'format') && c.opts.staged ? c.opts.staged : []
  if (files && (verb === 'lint' || verb === 'format') && c.opts.staged) {
    staged = staged.filter((f) => matchesPaths(c.root, files, f))
    if (!staged.length) return []
  }
  const withStaged: Ctx = { ...c, opts: { ...c.opts, extra: [...staged, ...(c.opts.extra ?? [])] } }
  return fromValue(withStaged, run, c.root)
}

/** `file` (repo-relative) is `dir` or under it. An empty `dir` is the repo root: every file. */
const under = (dir: string, file: string): boolean => !dir || file === dir || file.startsWith(`${dir}/`)

/** `file` and each of its ancestor dirs, nearest last: `a/b/c.ts` → `a`, `a/b`, `a/b/c.ts`. */
function withAncestors(file: string): string[] {
  const parts = file.split('/')
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'))
}

/**
 * One `targets.<name>.paths` entry against a file: a dir, or a glob matched against the file and
 * each of its ancestor dirs, so an entry naming directories (`packages/*`) owns what is under them.
 */
function matchesPath(root: string, entry: string, file: string): boolean {
  const dir = relative(root, resolve(root, entry))
  if (dir && !dir.startsWith('..') && under(dir, file)) return true
  const glob = new Bun.Glob(entry.replace(/^\.\//, '').replace(/\/+$/, ''))
  return withAncestors(file).some((p) => glob.match(p))
}

/** A positive `paths` entry matches `file`, whatever the `!entries` say. */
const included = (root: string, paths: string[], file: string): boolean =>
  paths.some((p) => !p.startsWith('!') && matchesPath(root, p, file))

/** `paths` as a whole: any positive entry matches, and no `!entry` (an exclusion) does. */
export function matchesPaths(root: string, paths: string[], file: string): boolean {
  const excluded = paths.filter((p) => p.startsWith('!')).map((p) => p.slice(1))
  return included(root, paths, file) && !excluded.some((p) => matchesPath(root, p, file))
}

const derivedDirs = new WeakMap<TargetConfig, { root: string; dirs: string[] }>()

/**
 * The target's `paths` plus the workspace packages it depends on (`affected.dependencies`, on by
 * default): derived dirs act as hand-written entries. Nothing is derived for the built-in `kit`
 * target or a target at the repo root, whose selection `paths` alone decides.
 */
function ownedPaths(
  root: string,
  config: KitConfig | undefined,
  t: Pick<TargetConfig, 'dir' | 'paths'>,
): string[] {
  const own = t.paths ?? []
  const key = t as TargetConfig
  if (!config || config.affected?.dependencies === false || isKitTarget(key)) return own
  if (relative(root, resolve(root, t.dir)) === '') return own
  let cached = derivedDirs.get(key)
  if (cached?.root !== root) {
    cached = { root, dirs: workspaceDependencyDirs(root, t.dir) }
    derivedDirs.set(key, cached)
  }
  return cached.dirs.length ? [...own, ...cached.dirs] : own
}

/**
 * Whether the target claims `file`: under its `dir` or matched by a positive `paths` entry. A file
 * it claims and then excludes with a `!entry` does not affect it, but is not unowned either.
 */
function claims(root: string, config: KitConfig, t: TargetConfig, file: string): boolean {
  if (file.startsWith('../')) return false
  // The built-in `kit` target leaves the config and the kit pin unclaimed: they affect every target.
  if (isKitTarget(t)) return kitTargetOwns(file)
  if (pathsOnly(root, t)) return included(root, t.paths ?? [], file)
  return (
    under(relative(root, resolve(root, t.dir)), file) || included(root, ownedPaths(root, config, t), file)
  )
}

/** A target at the repo root with a positive `paths` entry: only those paths select and claim it, not its `dir`. */
function pathsOnly(root: string, t: Pick<TargetConfig, 'dir' | 'paths'>): boolean {
  return relative(root, resolve(root, t.dir)) === '' && (t.paths ?? []).some((p) => !p.startsWith('!'))
}

/**
 * Whether any of `files` (repo-relative) belongs to the target: under its `dir`, or matching its
 * `paths`. The one selection rule for `--staged` and `--affected`. A file outside the kit root
 * (`../…`) belongs to no target.
 */
export function touches(
  root: string,
  t: Pick<TargetConfig, 'dir' | 'paths'>,
  files: string[],
  config?: KitConfig,
): boolean {
  const dir = relative(root, resolve(root, t.dir))
  const own = !pathsOnly(root, t)
  const paths = ownedPaths(root, config, t)
  return files.some((f) => !f.startsWith('../') && ((own && under(dir, f)) || matchesPaths(root, paths, f)))
}

/**
 * Targets `--affected` runs for `files` (changed files, repo-relative). A file under no target's
 * `dir` and matching no target's positive `paths` (root lockfile, CI, shared tooling) affects every
 * target; one a target claims and then excludes with a `!entry` is ignored instead. A target at
 * the repo root without `paths` is affected by any change but claims no file, so the first rule
 * still holds; with `paths` it claims and is affected by those files only. A target with
 * `affected.unclaimed: false` is never selected by an unclaimed file, only by what it claims.
 */
export function affectedTargets(root: string, config: KitConfig, files: string[]): string[] {
  const all = Object.entries(config.targets)
  if (!files.length) return []
  const rootTarget = (t: TargetConfig) => relative(root, resolve(root, t.dir)) === '' && !pathsOnly(root, t)
  const owned = all.filter(([, t]) => !rootTarget(t))
  const orphan = files.some((f) => f !== KIT_PACKAGE && !owned.some(([, t]) => claims(root, config, t, f)))
  // A root target without `paths` takes every change, the ones outside the kit root included.
  const hit = (t: TargetConfig) =>
    (orphan && t.affected?.unclaimed !== false) || touches(root, t, files, config)
  return all.filter(([, t]) => hit(t) || rootTarget(t)).map(([n]) => n)
}

/**
 * Plan a run of `verbs` (one, or `check` = lint + typecheck) over the selected targets.
 * Groups: missing package installs, the workspace (prepare, then each verb), then each target in
 * config order.
 */
export function planVerbs(
  root: string,
  config: KitConfig,
  verbs: Verb[],
  opts: PlanOptions = {},
): PlannedGroup[] {
  const sel = selectTargets(config, opts.targets, verbs.includes('lint'))
  const c: Ctx = { root, config, opts }
  const groups: PlannedGroup[] = []
  const affected = opts.affected && new Set(affectedTargets(root, config, opts.affected))
  // The workspace runs whenever anything changed (or was staged).
  if (sel.workspace && !(opts.staged && !opts.staged.length) && !(opts.affected && !opts.affected.length)) {
    const commands: PlannedCommand[] = []
    if (verbs.some((v) => PREPARES.includes(v))) commands.push(...workspaceCommands(c, 'prepare'))
    // prepare runs even with no workspace verb command: target steps need the codegen too.
    commands.push(...verbs.flatMap((v) => workspaceCommands(c, v)))
    if (commands.length) groups.push({ title: WORKSPACE, commands })
  }
  for (const [name, t] of sel.targets) {
    if (opts.staged && !touches(root, t, opts.staged, config)) continue
    if (affected && !affected.has(name)) continue
    const commands = verbs.flatMap((v) => targetCommands(root, config, name, v, opts) ?? [])
    if (commands.length) groups.push({ title: name, commands })
  }
  // `before` runs once, ahead of the targets that got a command, after the installs.
  const before = beforeSteps(
    config,
    groups.map((g) => g.title).filter((n) => n in config.targets),
    verbs,
    opts.yes,
  )
  if (before.length) {
    const env = { KIT_ROOT: root }
    groups.unshift({ title: BEFORE, commands: before.map((b) => ({ ...b, cwd: root, env })) })
  }
  const install = installGroup(
    root,
    config,
    groups.map((g) => g.title),
    groups.some((g) => g.title === WORKSPACE),
  )
  if (install) groups.unshift(install)
  // The flow check runs with an unrestricted lint or when named; staged and affected narrow it to flow files.
  if (
    verbs.includes('lint') &&
    config.maestro &&
    (!opts.targets?.length || opts.targets.includes(MAESTRO_GROUP))
  ) {
    const changed = opts.staged ?? opts.affected
    const group = maestroLintGroup(root, config, { staged: changed })
    if (group) groups.push(group)
  }
  return groups
}

export function suggest(token: string, candidates: string[]): string | undefined {
  const dist = (a: string, b: string) => {
    const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [
      i,
      ...Array<number>(b.length).fill(0),
    ])
    for (let j = 1; j <= b.length; j++) d[0]![j] = j
    for (let i = 1; i <= a.length; i++)
      for (let j = 1; j <= b.length; j++)
        d[i]![j] = Math.min(
          d[i - 1]![j]! + 1,
          d[i]![j - 1]! + 1,
          d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
        )
    return d[a.length]![b.length]!
  }
  const best = candidates.map((c) => [c, dist(token, c)] as const).sort((x, y) => x[1] - y[1])[0]
  return best && best[1] <= 2 ? best[0] : undefined
}
