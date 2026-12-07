import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { KIT_DIR } from '../config/load'
import type { KitConfig, TargetConfig, Verb } from '../config/schema'
import { stripJsonc } from './cloudflare'
import { kitDir } from './fastlane'
import { installRoot } from './pm'
import { workspaceCovers } from './workspace-deps'
import type { PlannedCommand } from './targets'

/**
 * The built-in `kit` target: the repo's own kit code under `.kit/` (commands, preflights, tests),
 * type-checked, linted, formatted and tested with no setup in the repo. The compiler options come
 * from `@jordond/kit/tsconfig.json` and the lint and format settings from `@jordond/kit/vite`, unless
 * `.kit/` has a tsconfig.json or a vite.config.ts of its own. A target the repo declares under the
 * same name, or over the same directory, replaces it.
 */

export const KIT_TARGET = 'kit'

/** Directories of `.kit/` that hold the repo's code; the base tsconfig includes them and kit.config.ts. */
export const KIT_CODE_DIRS = ['commands', 'preflights', 'test']

/** What a `.kit/tsconfig.json` extends to get kit's compiler options. */
export const KIT_TSCONFIG = '@jordond/kit/tsconfig.json'

/** The one line `kit init` writes to `.kit/tsconfig.json`. */
export const KIT_TSCONFIG_FILE = `{ "extends": "${KIT_TSCONFIG}" }\n`

/** The packages behind the target's commands: what a repo adds to the install dir to get them. */
export const KIT_TOOLS = { tsc: 'typescript', vp: 'vite-plus' } as const
export type KitTool = keyof typeof KIT_TOOLS

const VITE_CONFIGS = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map((ext) => `vite.config.${ext}`)

/** The synthesized targets; `planVerbs` asks through `isKitTarget` whose commands to use. */
const builtin = new WeakSet<TargetConfig>()

export const isKitTarget = (t: TargetConfig): boolean => builtin.has(t)

/** `.kit/` holds code of the repo's own: a commands, preflights or test directory. */
export function hasKitCode(root: string, exists: (path: string) => boolean = existsSync): boolean {
  return KIT_CODE_DIRS.some((d) => exists(join(root, KIT_DIR, d)))
}

/**
 * `config` with the built-in `kit` target added after the repo's own, or `config` itself when
 * `.kit/` holds no code or the repo declares a target named `kit` or one whose dir is `.kit`.
 */
export function withKitTarget(root: string, config: KitConfig): KitConfig {
  if (config.targets[KIT_TARGET] || !hasKitCode(root)) return config
  const dir = resolve(root, KIT_DIR)
  if (Object.values(config.targets).some((t) => resolve(root, t.dir) === dir)) return config
  const target: TargetConfig = { kind: 'custom', dir: KIT_DIR }
  builtin.add(target)
  return { ...config, targets: { ...config.targets, [KIT_TARGET]: target } }
}

/**
 * Files under `.kit/` the built-in target does not own for `--affected`: the config and the kit pin
 * are the whole repo's, so a change to one still affects every target.
 */
const SHARED_FILES = ['kit.config.ts', 'package.json', 'bun.lock', 'bun.lockb'].map((f) => `${KIT_DIR}/${f}`)

/** Whether `file` (repo-relative) is the built-in target's alone. */
export const kitTargetOwns = (file: string): boolean =>
  file.startsWith(`${KIT_DIR}/`) && !SHARED_FILES.includes(file)

/** The repo's `.kit/tsconfig.json`, repo-relative, when it has one. */
export function repoTsconfig(root: string): string | undefined {
  const file = join(KIT_DIR, 'tsconfig.json')
  return existsSync(join(root, file)) ? file : undefined
}

/** The repo's `.kit/vite.config.*`, repo-relative, when it has one. */
export function repoViteConfig(root: string): string | undefined {
  return VITE_CONFIGS.map((f) => join(KIT_DIR, f)).find((f) => existsSync(join(root, f)))
}

/** kit's base tsconfig: `@jordond/kit/tsconfig.json` of the running kit. */
export const baseTsconfigPath = (): string => join(kitDir(), 'config', 'tsconfig.json')

/** The base tsconfig, parsed. */
export function baseTsconfig(): Tsconfig {
  return JSON.parse(readFileSync(baseTsconfigPath(), 'utf8')) as Tsconfig
}

/** kit's Vite+ preset as a file `vp -c` loads: the built one, or the source in a checkout. */
export function presetPath(): string {
  const built = join(kitDir(), 'dist', 'vite.js')
  return existsSync(built) ? built : join(kitDir(), 'src', 'vite.ts')
}

/** Where kit keeps the tsconfig it writes for a `.kit/` that has none. */
function cacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.KIT_CACHE_DIR || join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'kit')
}

/**
 * The tsconfig for a `.kit/` without one: kit's base, pointed at this repo's files. The base names
 * its files relative to the config that extends it, and a config outside the repo has none beside
 * it, so the paths are absolute here; `typeRoots` does the same for `types: ["bun"]`.
 */
export function fallbackTsconfig(root: string): { path: string; content: string } {
  const dir = join(root, KIT_DIR)
  const content = {
    extends: baseTsconfigPath(),
    compilerOptions: { typeRoots: [join(installRoot(dir, root), 'node_modules', '@types')] },
    include: [...KIT_CODE_DIRS.map((d) => join(dir, d)), join(dir, 'kit.config.ts')],
  }
  return {
    path: join(cacheDir(), 'tsconfig', Bun.hash(root).toString(36), 'tsconfig.json'),
    content: `${JSON.stringify(content, null, 2)}\n`,
  }
}

/**
 * Under `KIT_DEV=<kit checkout>`: `paths` that send `@jordond/kit` imports to that checkout's built
 * types (`dist/*.d.ts`, from `bun run build`), so `.kit/` type-checks against the kit that runs, not
 * the release in node_modules: a config key the release lacks is not an error. Its sources are not
 * used: they would be type-checked under the repo's compiler options. Undefined otherwise, or when
 * the checkout has no build.
 */
export function devKitPaths(env: NodeJS.ProcessEnv = process.env): Record<string, string[]> | undefined {
  if (!env.KIT_DEV) return undefined
  const dist = join(resolve(env.KIT_DEV), 'dist')
  if (!existsSync(join(dist, 'index.d.ts'))) return undefined
  return {
    '@jordond/kit': [join(dist, 'index.d.ts')],
    '@jordond/kit/vite': [join(dist, 'vite.d.ts')],
    '@jordond/kit/zod': [join(dist, 'zod.d.ts')],
  }
}

/** Write `content` to `path` when it is missing or stale; the path. */
function ensureFile(path: string, content: string): string {
  if (!existsSync(path) || readFileSync(path, 'utf8') !== content) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  return path
}

/** Write the fallback tsconfig when it is missing or stale; its path. */
function ensureFallbackTsconfig(root: string): string {
  const { path, content } = fallbackTsconfig(root)
  return ensureFile(path, content)
}

/**
 * The tsconfig `tsc` runs with: the repo's `.kit/tsconfig.json`, else kit's fallback. Under
 * `KIT_DEV`, a config beside the fallback that extends it and adds `devKitPaths` (after any `paths`
 * the repo's own config has). `own` is relative to `.kit/`.
 */
function typecheckTsconfig(root: string, own: boolean): string {
  const base = own ? join(root, KIT_DIR, 'tsconfig.json') : ensureFallbackTsconfig(root)
  const dev = devKitPaths()
  if (!dev) return own ? 'tsconfig.json' : base
  const dir = join(root, KIT_DIR)
  let repoPaths: Record<string, string[]> = {}
  let include: string[] | undefined
  if (own) {
    try {
      const parsed = JSON.parse(stripJsonc(readFileSync(base, 'utf8'))) as Tsconfig
      const paths = parsed.compilerOptions?.paths
      if (typeof paths === 'object' && paths !== null) repoPaths = paths as Record<string, string[]>
      include = parsed.include?.map((p) => resolve(dir, p))
    } catch {
      // Unreadable: tsc reports it from the base.
    }
  }
  // `${configDir}` in kit's base, and `types` lookups, resolve from this config's dir, which is not
  // `.kit/`: name the files and the type roots absolutely, as the fallback does.
  const content = {
    extends: base,
    compilerOptions: {
      paths: { ...repoPaths, ...dev },
      ...(own ? { typeRoots: [join(installRoot(dir, root), 'node_modules', '@types')] } : {}),
    },
    ...(own
      ? { include: include ?? [...KIT_CODE_DIRS.map((d) => join(dir, d)), join(dir, 'kit.config.ts')] }
      : {}),
  }
  const path = join(cacheDir(), 'tsconfig', Bun.hash(root).toString(36), 'tsconfig.dev.json')
  return ensureFile(path, `${JSON.stringify(content, null, 2)}\n`)
}

/** The dependencies `<dir>/package.json` declares, of any sort. */
function declared(dir: string): string[] {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>
    return ['dependencies', 'devDependencies', 'optionalDependencies'].flatMap((k) =>
      Object.keys((pkg[k] as Record<string, string> | undefined) ?? {}),
    )
  } catch {
    return []
  }
}

/**
 * The path of a tool's binary for `.kit/`: in its node_modules or an ancestor's up to the repo
 * root. In a clone that has not been installed yet, a tool the manifest declares resolves to where
 * the install will put it, since the run installs first. Undefined when the repo does not have it:
 * `bun x` would fetch whatever npm package has the binary's name.
 */
export function kitTool(root: string, tool: KitTool): string | undefined {
  const stop = resolve(root)
  for (let d = resolve(root, KIT_DIR); ; d = dirname(d)) {
    const bin = join(d, 'node_modules', '.bin', tool)
    if (existsSync(bin)) return bin
    if (d === stop || dirname(d) === d) break
  }
  const install = installRoot(join(root, KIT_DIR), root)
  if (!existsSync(join(install, 'node_modules')) && declared(install).includes(KIT_TOOLS[tool])) {
    return join(install, 'node_modules', '.bin', tool)
  }
  return undefined
}

/**
 * The tool packages the repo lacks, for the hint that names the install. A repo whose workspace lint
 * runs its own linter over the tree, `.kit/` included, does not need vite-plus.
 */
export function missingKitTools(root: string, config?: Pick<KitConfig, 'workspace'>): string[] {
  const tools = (Object.keys(KIT_TOOLS) as KitTool[]).filter(
    (t) => t !== 'vp' || !(config && workspaceCovers(config, 'lint')),
  )
  return tools.filter((t) => !kitTool(root, t)).map((t) => KIT_TOOLS[t])
}

/** `bun add` for the tools `.kit/` lacks, run in the install dir. */
export function kitToolsInstall(root: string, missing: string[]): string {
  const dir = installRoot(join(root, KIT_DIR), root)
  const where = dir === resolve(root) ? '' : `cd ${KIT_DIR} && `
  // `types: ["bun"]` in the base needs the types package next to the compiler.
  const types = missing.includes(KIT_TOOLS.tsc) && !existsSync(join(dir, 'node_modules/@types/bun'))
  return `${where}bun add -d ${[...missing, ...(types ? ['@types/bun'] : [])].join(' ')}`
}

/** A test file under one of the code directories: `bun test` exits 1 when it finds none. */
function hasTests(root: string): boolean {
  const glob = new Bun.Glob('**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}')
  return KIT_CODE_DIRS.some((d) => {
    const cwd = join(root, KIT_DIR, d)
    return existsSync(cwd) && !glob.scanSync({ cwd, onlyFiles: true }).next().done
  })
}

/**
 * The built-in target's commands for a verb, run in `.kit/`:
 * - typecheck: `tsc --noEmit` with `.kit/tsconfig.json`, else kit's base;
 * - lint: `vp lint` and `vp fmt --check` with `.kit/vite.config.ts`, else kit's preset;
 * - format: `vp fmt`;
 * - test: `bun test`, when there is a test file.
 * A verb whose tool the repo does not have plans nothing.
 */
export function kitTargetCommands(root: string, verb: Verb, extra: readonly string[] = []): PlannedCommand[] {
  const cwd = join(root, KIT_DIR)
  const command = (title: string, cmd: string[]): PlannedCommand => ({ title, cmd: [...cmd, ...extra], cwd })
  if (verb === 'test') return hasTests(root) ? [command('bun test', ['bun', 'test'])] : []
  if (verb !== 'typecheck' && verb !== 'lint' && verb !== 'format') return []

  const own = repoTsconfig(root) !== undefined
  if (verb === 'typecheck') {
    const tsc = kitTool(root, 'tsc')
    if (!tsc) return []
    return [command('tsc --noEmit', [tsc, '--noEmit', '-p', typecheckTsconfig(root, own)])]
  }
  const vp = kitTool(root, 'vp')
  if (!vp) return []
  const repoVite = repoViteConfig(root)
  const config = repoVite ? [] : ['-c', presetPath()]
  if (verb === 'format') return [command('vp fmt', [vp, 'fmt', ...config])]
  // Type-aware rules need the project: without a tsconfig in `.kit/`, the one kit writes.
  const project = own ? [] : ['--tsconfig', ensureFallbackTsconfig(root)]
  // Under KIT_DEV the linter's compiler diagnostics would read the release's types (it finds each
  // file's tsconfig itself), so they are off there: `tsc` reports them against the checkout's.
  const lintConfig = devKitPaths()
    ? ['-c', devLintConfig(root, repoVite ? join(root, repoVite) : presetPath())]
    : config
  return [
    command('vp lint', [vp, 'lint', ...lintConfig, ...project]),
    command('vp fmt --check', [vp, 'fmt', '--check', ...config]),
  ]
}

/** A vite config for `vp lint` under KIT_DEV: `base` with the compiler's diagnostics off. */
function devLintConfig(root: string, base: string): string {
  const content = [
    `import base from ${JSON.stringify(base)}`,
    'export default { ...base, lint: { ...base.lint, options: { ...base.lint?.options, typeCheck: false } } }',
    '',
  ].join('\n')
  return ensureFile(join(cacheDir(), 'tsconfig', Bun.hash(root).toString(36), 'vite.dev.config.mjs'), content)
}

export interface Tsconfig {
  extends?: string | string[]
  compilerOptions?: Record<string, unknown>
  include?: string[]
  [key: string]: unknown
}

/** A tsconfig's text (JSONC) parsed; undefined when it does not parse to an object. */
export function parseTsconfig(text: string): Tsconfig | undefined {
  try {
    const data: unknown = JSON.parse(stripJsonc(text))
    return typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as Tsconfig) : undefined
  } catch {
    return undefined
  }
}

/** Compiler option values compared as tsc reads them: `Bundler` is `bundler`. */
const same = (a: unknown, b: unknown): boolean => {
  const norm = (v: unknown) =>
    JSON.stringify(v, (_k, x: unknown) => (typeof x === 'string' ? x.toLowerCase() : x))
  return norm(a) === norm(b)
}

const extendsKit = (t: Tsconfig): boolean =>
  (Array.isArray(t.extends) ? t.extends : [t.extends]).includes(KIT_TSCONFIG)

/** `paths` that only pins zod to the local copy: what `@jordond/kit/zod` replaces. */
export function pinsZod(t: Tsconfig): boolean {
  const paths = t.compilerOptions?.paths
  return typeof paths === 'object' && paths !== null && 'zod' in paths
}

/**
 * Whether a `.kit/tsconfig.json` sets nothing beyond the base: every compiler option it states has
 * the base's value (a `paths` entry that only pins zod aside), and it includes nothing the base
 * does not. The one-line form, which only extends the base, is not a repeat.
 */
export function tsconfigRepeatsBase(repo: Tsconfig, base: Tsconfig): boolean {
  const { extends: _extends, compilerOptions = {}, include, $schema: _schema, ...rest } = repo
  if (Object.keys(rest).length) return false
  // Another base brings options of its own.
  if (repo.extends !== undefined && !extendsKit(repo)) return false
  const options = Object.entries(compilerOptions)
  if (extendsKit(repo) && !options.length && include === undefined) return false
  const strip = (p: string) =>
    p
      .replace(/^\$\{configDir\}\//, '')
      .replace(/^\.\//, '')
      .replace(/\/+$/, '')
  const defaults = new Set((base.include ?? []).map(strip))
  if (include !== undefined && !include.every((p) => defaults.has(strip(p)))) return false
  return options.every(([key, value]) => {
    if (key === 'paths') return Object.keys(value as object).every((k) => k === 'zod')
    return same(value, base.compilerOptions?.[key])
  })
}

/**
 * Whether a loaded `.kit/vite.config.*` is the preset and nothing else: the same `fmt` and `lint`,
 * and no other block (a `test`, `pack` or plugin entry is the repo's own).
 */
export function viteConfigRepeatsPreset(config: unknown, preset: { fmt: object; lint: object }): boolean {
  if (typeof config !== 'object' || config === null) return false
  const { fmt, lint, plugins, ...rest } = config as Record<string, unknown>
  if (Object.values(rest).some((v) => v !== undefined)) return false
  // vite-plus's `defineConfig` adds plugins of its own; any other is the repo's.
  const own = (p: unknown) => !String((p as { name?: unknown } | null)?.name).startsWith('vite-plus:')
  if (plugins !== undefined && (!Array.isArray(plugins) || plugins.flat(Infinity).some(own))) return false
  const eq = (a: unknown, b: unknown) => Bun.deepEquals(a, b, true)
  return (fmt === undefined || eq(fmt, preset.fmt)) && (lint === undefined || eq(lint, preset.lint))
}
