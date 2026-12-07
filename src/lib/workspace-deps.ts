import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { KitConfig, TargetConfig, Verb } from '../config/schema'
import { installRoot, localDependencies } from './pm'

/**
 * The workspace packages a target depends on, for `--affected`, `kit affected` and `--staged`
 * (`affected.dependencies`). Read from package.json files only: the `workspaces` of the install
 * root, then every dependency whose name is a workspace package (whatever its version spec) and
 * `link:`, `file:` and relative specs, transitively. Relative imports and tsconfig `extends` are
 * invisible here.
 */

const DEP_KEYS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const data: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/** `workspaces` of a package.json: the array, or `{ packages }`. */
function workspacePatterns(pkg: Record<string, unknown>): string[] {
  const w = pkg.workspaces
  const list = Array.isArray(w)
    ? w
    : w && typeof w === 'object' && Array.isArray((w as { packages?: unknown }).packages)
      ? (w as { packages: unknown[] }).packages
      : []
  return list.filter((p): p is string => typeof p === 'string' && !!p)
}

const clean = (p: string): string => p.replace(/^\.\//, '').replace(/\/+$/, '')

/** Dirs (relative to `base`) holding a package.json, walking down and never into node_modules or .git. */
function walkPackageDirs(base: string, rel = ''): string[] {
  const out: string[] = []
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(join(base, rel), { withFileTypes: true })
  } catch {
    return out
  }
  if (rel && entries.some((e) => e.isFile() && e.name === 'package.json')) out.push(rel)
  for (const e of entries) {
    if (e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git') {
      out.push(...walkPackageDirs(base, rel ? `${rel}/${e.name}` : e.name))
    }
  }
  return out
}

/** Memoized per install root, for the life of the process (package.json files are read once). */
const packagesByRoot = new Map<string, Map<string, string>>()

/** Package name → absolute dir for every workspace package under `wsRoot`. */
function workspacePackages(wsRoot: string): Map<string, string> {
  const cached = packagesByRoot.get(wsRoot)
  if (cached) return cached
  const found = new Map<string, string>()
  packagesByRoot.set(wsRoot, found)
  const pkg = readJson(join(wsRoot, 'package.json'))
  if (!pkg) return found
  const patterns = workspacePatterns(pkg)
  const excluded = patterns.filter((p) => p.startsWith('!')).map((p) => new Bun.Glob(clean(p.slice(1))))
  const dirs = new Set<string>()
  for (const pattern of patterns.filter((p) => !p.startsWith('!')).map(clean)) {
    if (pattern.includes('**')) {
      // A `**` scan would descend into node_modules: walk, pruning it, and match the dirs.
      const glob = new Bun.Glob(pattern)
      for (const d of walkPackageDirs(wsRoot)) if (glob.match(d)) dirs.add(d)
    } else {
      for (const file of new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: wsRoot, onlyFiles: true })) {
        if (!file.split('/').includes('node_modules')) dirs.add(file.slice(0, -'/package.json'.length))
      }
    }
  }
  for (const rel of dirs) {
    if (excluded.some((g) => g.match(rel))) continue
    const name = readJson(join(wsRoot, rel, 'package.json'))?.name
    if (typeof name === 'string' && name) found.set(name, resolve(wsRoot, rel))
  }
  return found
}

/** Absolute dirs `start` depends on within its workspace, transitively (not `start` itself). */
function dependenciesOf(root: string, packages: Map<string, string>, start: string): string[] {
  const out: string[] = []
  const seen = new Set<string>([start])
  const visit = (abs: string) => {
    const pkg = readJson(join(abs, 'package.json'))
    if (!pkg) return
    const next: string[] = []
    for (const key of DEP_KEYS) {
      const deps = pkg[key]
      if (!deps || typeof deps !== 'object') continue
      // A dependency on a workspace package's name is one, whatever the version spec.
      for (const name of Object.keys(deps as Record<string, unknown>)) {
        const dir = packages.get(name)
        if (dir) next.push(dir)
      }
    }
    for (const rel of localDependencies(root, relative(root, abs) || '.', true)) next.push(resolve(root, rel))
    for (const dep of next) {
      if (seen.has(dep)) continue
      seen.add(dep)
      out.push(dep)
      visit(dep)
    }
  }
  visit(start)
  return out
}

const inside = (root: string, abs: string): string | undefined => {
  const rel = relative(root, abs)
  return rel && !rel.startsWith('..') ? rel : undefined
}

/** Repo-relative dirs `dir` depends on within its workspace, transitively. Empty when it has none. */
export function workspaceDependencyDirs(root: string, dir: string): string[] {
  const start = resolve(root, dir)
  const packages = workspacePackages(installRoot(start, root))
  return dependenciesOf(root, packages, start).flatMap((d) => inside(root, d) ?? [])
}

/** Repo-relative dirs the install root's own package.json depends on: every target may reach them. */
function rootDependencyDirs(root: string, dir: string): string[] {
  const wsRoot = installRoot(resolve(root, dir), root)
  return dependenciesOf(root, workspacePackages(wsRoot), wsRoot).flatMap((d) => inside(root, d) ?? [])
}

/**
 * Derived dirs of a target, cached per target object for the life of the process (the targets of a
 * loaded config, `withKitTarget` copies included, are the same objects). Keyed also by repo root.
 */
const derived = new WeakMap<object, { root: string; dirs: string[]; viaRoot: Set<string> }>()

/**
 * A target's `paths` for selection (`select`) and for claiming (`claim`). `select` adds the workspace
 * packages it depends on unless `affected.dependencies` is `false`. `claim` adds them only with
 * `affected.dependencies: 'claim'`, minus the packages the root manifest itself depends on (they stay
 * unclaimed). Nothing is derived for the built-in `kit` target (`builtin`) or a target at the repo root.
 */
export function targetPaths(
  root: string,
  config: Pick<KitConfig, 'affected'>,
  t: Pick<TargetConfig, 'dir' | 'paths'>,
  builtin = false,
): { select: string[]; claim: string[] } {
  const own = t.paths ?? []
  const mode = config.affected?.dependencies
  if (mode === false || builtin || relative(root, resolve(root, t.dir)) === '') {
    return { select: own, claim: own }
  }
  let cached = derived.get(t)
  if (cached?.root !== root) {
    cached = {
      root,
      dirs: workspaceDependencyDirs(root, t.dir),
      viaRoot: new Set(rootDependencyDirs(root, t.dir)),
    }
    derived.set(t, cached)
  }
  const select = cached.dirs.length ? [...own, ...cached.dirs] : own
  const claimed = mode === 'claim' ? cached.dirs.filter((d) => !cached.viaRoot.has(d)) : []
  return { select, claim: claimed.length ? [...own, ...claimed] : own }
}

/** The files of a `{ run, files }` workspace value; undefined for a plain command. */
export function workspaceFilesOf(value: unknown): string[] | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as { files?: string[] }).files
    : undefined
}

/** `workspace.<verb>` is set and covers every target: not off, and not a `{ run, files }` for some files. */
export function workspaceCovers(config: Pick<KitConfig, 'workspace'>, verb: Verb): boolean {
  const value = config.workspace?.[verb]
  return value !== undefined && value !== false && !workspaceFilesOf(value)
}
