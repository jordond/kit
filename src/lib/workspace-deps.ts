import { readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { installRoot, localDependencies } from './pm'

/**
 * The workspace packages a target depends on, so `--affected` and `--staged` select it when one of
 * them changes (`affected.dependencies`, default on). Read from package.json files only: the
 * `workspaces` of the install root, then `workspace:` specs and `link:`/`file:`/relative ones.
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

/** Package name → absolute dir for every workspace package under `wsRoot`. */
function workspacePackages(wsRoot: string): Map<string, string> {
  const pkg = readJson(join(wsRoot, 'package.json'))
  const found = new Map<string, string>()
  if (!pkg) return found
  const patterns = workspacePatterns(pkg)
  const excluded = patterns.filter((p) => p.startsWith('!')).map((p) => new Bun.Glob(clean(p.slice(1))))
  for (const pattern of patterns.filter((p) => !p.startsWith('!'))) {
    const glob = new Bun.Glob(`${clean(pattern)}/package.json`)
    for (const file of glob.scanSync({ cwd: wsRoot, onlyFiles: true })) {
      if (file.split('/').includes('node_modules')) continue
      const rel = file.slice(0, -'/package.json'.length)
      if (excluded.some((g) => g.match(rel))) continue
      const name = readJson(join(wsRoot, file))?.name
      if (typeof name === 'string' && name) found.set(name, resolve(wsRoot, rel))
    }
  }
  return found
}

/** Repo-relative dirs `dir` depends on within its workspace, transitively. Empty when it has none. */
export function workspaceDependencyDirs(root: string, dir: string): string[] {
  const start = resolve(root, dir)
  const packages = workspacePackages(installRoot(start, root))
  const out: string[] = []
  const seen = new Set<string>([start])
  const visit = (abs: string) => {
    const pkg = readJson(join(abs, 'package.json'))
    if (!pkg) return
    const next: string[] = []
    for (const key of DEP_KEYS) {
      const deps = pkg[key]
      if (!deps || typeof deps !== 'object') continue
      for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) {
        const target =
          typeof spec === 'string' && spec.startsWith('workspace:') ? packages.get(name) : undefined
        if (target) next.push(target)
      }
    }
    for (const rel of localDependencies(root, relative(root, abs) || '.', true)) next.push(resolve(root, rel))
    for (const dep of next) {
      if (seen.has(dep)) continue
      seen.add(dep)
      const rel = relative(root, dep)
      if (!rel || rel.startsWith('..')) continue
      out.push(rel)
      visit(dep)
    }
  }
  visit(start)
  return out
}
