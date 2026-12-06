import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

export type PackageManager = 'bun' | 'pnpm' | 'yarn' | 'npm'

const LOCKFILES: [string, PackageManager][] = [
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
]

/** Package manager for `dir`: the nearest lockfile walking up to `root`. Defaults to bun. */
export function detectPackageManager(dir: string, root: string): PackageManager {
  let d = resolve(dir)
  const stop = resolve(root)
  while (true) {
    for (const [file, pm] of LOCKFILES) if (existsSync(join(d, file))) return pm
    if (d === stop) return 'bun'
    const parent = dirname(d)
    if (parent === d) return 'bun'
    d = parent
  }
}

/**
 * `installRoot` and its package manager over repo-relative paths and an `exists` the caller owns (a
 * plan that must not read the disk): the nearest directory with a lockfile walking up to the repo
 * root, else the nearest with a package.json. Undefined when neither is found.
 */
export function installDirOf(
  dir: string,
  exists: (repoPath: string) => boolean,
): { dir: string; pm: PackageManager } | undefined {
  const up: string[] = []
  for (let d = join(dir, '.'); ; d = dirname(d)) {
    up.push(d)
    if (d === '.' || dirname(d) === d) break
  }
  for (const d of up) {
    const lock = LOCKFILES.find(([file]) => exists(join(d, file)))
    if (lock) return { dir: d, pm: lock[1] }
  }
  const pkg = up.find((d) => exists(join(d, 'package.json')))
  return pkg === undefined ? undefined : { dir: pkg, pm: 'bun' }
}

export const runScript = (pm: PackageManager, script: string): string[] => [pm, 'run', script]

/** Run a binary from node_modules (`bun x`, `pnpm exec`, …). */
export function pmExec(pm: PackageManager, bin: string, ...args: string[]): string[] {
  switch (pm) {
    case 'bun':
      return ['bun', 'x', bin, ...args]
    case 'pnpm':
      return ['pnpm', 'exec', bin, ...args]
    case 'yarn':
      return ['yarn', bin, ...args]
    case 'npm':
      return ['npx', '--no-install', bin, ...args]
  }
}

/** Scripts in `<dir>/package.json`, or undefined when there is none. */
export function packageScripts(dir: string): Record<string, string> | undefined {
  const file = join(dir, 'package.json')
  if (!existsSync(file)) return undefined
  try {
    return (JSON.parse(readFileSync(file, 'utf8')).scripts ?? {}) as Record<string, string>
  } catch {
    return undefined
  }
}

/** Repo-relative directories `<dir>/package.json` depends on by `file:` or `link:`. */
export function localDependencies(root: string, dir: string, bare = false): string[] {
  try {
    const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')) as Record<string, unknown>
    return ['dependencies', 'devDependencies', 'optionalDependencies']
      .flatMap((k) => Object.values((pkg[k] ?? {}) as Record<string, unknown>))
      .flatMap((v) =>
        typeof v === 'string'
          ? (/^(?:file|link):(.+)$/.exec(v)?.[1] ?? (bare ? (/^(\.{1,2}\/.*)$/.exec(v)?.[1] ?? []) : []))
          : [],
      )
      .map((path) => relative(root, resolve(root, dir, path)) || '.')
  } catch {
    return []
  }
}

// doctor --fix
/**
 * Where `<pm> install` runs for `dir`: the nearest directory with a lockfile walking up to `root`
 * (the same walk as `detectPackageManager`), else the nearest with a package.json, else `dir`.
 */
export function installRoot(dir: string, root: string): string {
  const stop = resolve(root)
  const up: string[] = []
  for (let d = resolve(dir); ; d = dirname(d)) {
    up.push(d)
    if (d === stop || dirname(d) === d) break
  }
  return (
    up.find((d) => LOCKFILES.some(([file]) => existsSync(join(d, file)))) ??
    up.find((d) => existsSync(join(d, 'package.json'))) ??
    resolve(dir)
  )
}

/** `<dir>/package.json` declares something to install: dependencies of any sort, or workspaces. */
function hasDependencies(dir: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>
    const filled = (v: unknown) => !!v && typeof v === 'object' && Object.keys(v).length > 0
    return ['dependencies', 'devDependencies', 'optionalDependencies', 'workspaces'].some((k) =>
      filled(pkg[k]),
    )
  } catch {
    return false
  }
}

/** `CI` is set to a truthy value: `true` or `1`. */
export const isCI = (env: Record<string, string | undefined> = process.env): boolean =>
  env.CI === 'true' || env.CI === '1'

/** Yarn 2+ (Berry): a `.yarnrc.yml` in `cwd`, or `packageManager` naming `yarn@2` or later. */
function isYarnBerry(cwd: string): boolean {
  if (existsSync(join(cwd, '.yarnrc.yml'))) return true
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { packageManager?: unknown }
    return typeof pkg.packageManager === 'string' && /^yarn@(?:[2-9]|\d{2,})(?:\.|$)/.test(pkg.packageManager)
  } catch {
    return false
  }
}

/**
 * `<pm> install` as a CI run wants it: the lockfile is followed and never rewritten. `cwd` is the
 * install root: `--immutable` is Yarn Berry's flag, Yarn 1 spells it `--frozen-lockfile`.
 */
export function frozenInstall(pm: PackageManager, cwd = '.'): string[] {
  switch (pm) {
    case 'bun':
      return ['bun', 'install', '--frozen-lockfile']
    case 'pnpm':
      return ['pnpm', 'install', '--frozen-lockfile']
    case 'yarn':
      return ['yarn', 'install', isYarnBerry(cwd) ? '--immutable' : '--frozen-lockfile']
    case 'npm':
      return ['npm', 'ci']
  }
}

/**
 * `<pm> install` for `dir` when its packages were never installed: the install root (see
 * `installRoot`) has a package.json with dependencies and no node_modules. Under CI (`ci`) the
 * install is frozen. Undefined otherwise;
 * an install that is merely out of date is left alone.
 */
export function missingInstall(
  dir: string,
  root: string,
  ci = isCI(),
): { cmd: string[]; cwd: string } | undefined {
  const cwd = installRoot(dir, root)
  if (existsSync(join(cwd, 'node_modules')) || !hasDependencies(cwd)) return undefined
  const pm = detectPackageManager(dir, root)
  // A frozen install needs a lockfile in the install root to freeze against.
  const locked = LOCKFILES.some(([file]) => existsSync(join(cwd, file)))
  return { cmd: ci && locked ? frozenInstall(pm, cwd) : [pm, 'install'], cwd }
}

/**
 * Whether `bin` is installed for `dir` (repo-relative or absolute): in its node_modules or in any
 * ancestor's up to the repo root, as Node resolves it. Every place `<pm> install` for `dir` can
 * install into is covered.
 */
export function hasBin(root: string, dir: string, bin: string): boolean {
  const stop = resolve(root)
  for (let d = resolve(root, dir); ; d = dirname(d)) {
    if (existsSync(join(d, 'node_modules/.bin', bin))) return true
    if (d === stop || dirname(d) === d) return false
  }
}
