import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { defineCommand, type KitContext } from '../cli/command'
import { installDir } from '../config/load'
import type { KitConfig } from '../config/schema'
import { KIT_TARGET } from '../lib/kit-target'
import { detectPackageManager, installDirOf } from '../lib/pm'

/**
 * `kit deps [update|latest]`, ported from brewd `cli deps` (+ `lib/manifests.ts`). What is out of
 * date across the bun workspace, and the two ways to move: `update` stays inside the declared
 * ranges (bun.lock only), `latest` rewrites the ranges themselves, the catalog entry first.
 * Both defend the root manifest's `catalog:` references, which `bun update` unpins.
 *
 * A repo with no root package.json (a Kotlin toolchain app, whose packages install per directory)
 * has no workspace to ask: the same three commands then run in each target directory that has a
 * package.json and in kit's install dir, and a target name narrows the run.
 */

// ── manifests ────────────────────────────────────────────────────────────────

export const CATALOG_REF = 'catalog:'
export const CATALOG_FIELD = 'catalog'

export const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const

export type DependencyField = (typeof DEPENDENCY_FIELDS)[number]

type DependencyMap = Record<string, string>

export interface PackageManifest {
  workspaces?: string[] | { packages?: string[]; catalog?: DependencyMap }
  catalog?: DependencyMap
  dependencies?: DependencyMap
  devDependencies?: DependencyMap
  peerDependencies?: DependencyMap
  optionalDependencies?: DependencyMap
  [key: string]: unknown
}

export interface CatalogRef {
  readonly field: DependencyField
  readonly name: string
}

export interface RangeChange {
  readonly field: DependencyField | typeof CATALOG_FIELD
  readonly from: string
  readonly to: string
}

export function readManifest(path: string): PackageManifest {
  return JSON.parse(readFileSync(path, 'utf8')) as PackageManifest
}

export function writeManifest(path: string, manifest: PackageManifest): void {
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
}

/** The workspace catalog: `workspaces.catalog`, or a top-level `catalog` (both are bun's). */
export function catalogOf(manifest: PackageManifest): DependencyMap | undefined {
  const ws = manifest.workspaces
  return (ws && !Array.isArray(ws) ? ws.catalog : undefined) ?? manifest.catalog
}

/** Member globs from `workspaces` (array or `{ packages }`). */
export function workspaceGlobs(manifest: PackageManifest): string[] {
  const ws = manifest.workspaces
  if (!ws) return []
  return Array.isArray(ws) ? ws : (ws.packages ?? [])
}

export function catalogRefs(manifest: PackageManifest): CatalogRef[] {
  const refs: CatalogRef[] = []
  for (const field of DEPENDENCY_FIELDS) {
    for (const [name, range] of Object.entries(manifest[field] ?? {})) {
      if (range === CATALOG_REF) refs.push({ field, name })
    }
  }
  return refs
}

/**
 * Bun's `bun update` rewrites the **root** manifest's `catalog:` pins into the literal version it
 * just resolved (workspace members keep theirs). Put back the pins that were there before.
 */
export function restoreCatalogRefs(manifest: PackageManifest, refs: readonly CatalogRef[]): string[] {
  const restored: string[] = []
  for (const { field, name } of refs) {
    const declared = manifest[field]
    if (declared === undefined || declared[name] === undefined || declared[name] === CATALOG_REF) continue
    declared[name] = CATALOG_REF
    restored.push(name)
  }
  return restored
}

/** The range for a bumped dependency, spelled like the current one: caret stays caret, exact stays exact. */
export function nextRange(current: string, latest: string): string {
  if (current.startsWith('~')) return `~${latest}`
  if (/^\d/.test(current)) return latest
  return `^${latest}`
}

export function setCatalogRange(
  manifest: PackageManifest,
  name: string,
  latest: string,
): RangeChange | undefined {
  const catalog = catalogOf(manifest)
  const current = catalog?.[name]
  if (catalog === undefined || current === undefined) return undefined
  const to = nextRange(current, latest)
  catalog[name] = to
  return { field: CATALOG_FIELD, from: current, to }
}

/** Every field of one manifest that names `name` with a literal range. `catalog:` and `workspace:` are references. */
export function setDeclaredRange(manifest: PackageManifest, name: string, latest: string): RangeChange[] {
  const changes: RangeChange[] = []
  for (const field of DEPENDENCY_FIELDS) {
    const declared = manifest[field]
    const current = declared?.[name]
    if (declared === undefined || current === undefined) continue
    if (current === CATALOG_REF || current.startsWith('workspace:')) continue
    const to = nextRange(current, latest)
    declared[name] = to
    changes.push({ field, from: current, to })
  }
  return changes
}

/** The root manifest and each workspace member's, as absolute paths. */
export function manifestPaths(root: string): string[] {
  const rootManifest = join(root, 'package.json')
  if (!existsSync(rootManifest)) return []
  const paths = [rootManifest]
  for (const pattern of workspaceGlobs(readManifest(rootManifest))) {
    const glob = new Bun.Glob(`${pattern.replace(/\/$/, '')}/package.json`)
    for (const file of [...glob.scanSync({ cwd: root, onlyFiles: true })].sort()) {
      if (!file.includes('node_modules')) paths.push(join(root, file))
    }
  }
  return paths
}

// ── where to run ─────────────────────────────────────────────────────────────

/** One directory `bun` runs in: the repo root of a workspace, or one install directory. */
export interface DepsDir {
  /** Repo-relative; `.` is the root. */
  readonly dir: string
  /** Target names that select it (`kit` for kit's install dir). */
  readonly names: readonly string[]
}

export interface DepsScope {
  /** False for a root package.json: one run at the root, and no target names. */
  readonly perDir: boolean
  readonly dirs: readonly DepsDir[]
}

/**
 * Where `kit deps` runs. A root package.json is the whole answer (`perDir: false`). Without one:
 * each target's install directory (the nearest lockfile or package.json at or above its `dir`), in
 * config order, then kit's install dir. A target with no package.json is left out.
 */
export function depsScope(
  root: string,
  config: Pick<KitConfig, 'targets'>,
  exists: (repoPath: string) => boolean = (p) => existsSync(join(root, p)),
): DepsScope {
  if (exists('package.json')) return { perDir: false, dirs: [{ dir: '.', names: [] }] }
  const names = new Map<string, string[]>()
  const add = (dir: string, name: string) => {
    if (!exists(join(dir, 'package.json'))) return
    const known = names.get(dir) ?? []
    if (!known.includes(name)) known.push(name)
    names.set(dir, known)
  }
  const kitDir = installDir(root, (p) => exists(relative(root, p)))
  for (const [name, t] of Object.entries(config.targets ?? {})) {
    // A lockfile left above a directory with no manifest beside it installs nothing: look below it.
    const at = installDirOf(t.dir, exists)?.dir
    const dir = at !== undefined && exists(join(at, 'package.json')) ? at : manifestDirOf(t.dir, exists)
    if (dir !== undefined && dir !== kitDir) add(dir, name)
  }
  if (kitDir !== '.') add(kitDir, KIT_TARGET)
  return { perDir: true, dirs: [...names].map(([dir, n]) => ({ dir, names: n })) }
}

/** Split `words` into the directories they name and the rest (package names), keeping scope order. */
export function narrowDirs(
  scope: DepsScope,
  words: readonly string[],
): { dirs: readonly DepsDir[]; rest: string[] } {
  if (!scope.perDir) return { dirs: scope.dirs, rest: [...words] }
  const named = (d: DepsDir, w: string) => d.names.includes(w) || d.dir === w
  const rest = words.filter((w) => !scope.dirs.some((d) => named(d, w)))
  const picked = scope.dirs.filter((d) => words.some((w) => named(d, w)))
  return { dirs: picked.length ? picked : scope.dirs, rest }
}

/** The nearest directory at or above `dir` (never the root) that has a package.json. */
function manifestDirOf(dir: string, exists: (repoPath: string) => boolean): string | undefined {
  for (let d = join(dir, '.'); d !== '.' && dirname(d) !== d; d = dirname(d)) {
    if (exists(join(d, 'package.json'))) return d
  }
  return undefined
}

// ── command ──────────────────────────────────────────────────────────────────

const OUTDATED_CMD = ['bun', 'outdated', '--filter', '*']

/**
 * Packages `bun outdated` lists with a newer version their declared range already allows. `(dev)`
 * is the table's annotation, not part of the name.
 */
export function inRangeOutdated(table: string): string[] {
  const names = new Set<string>()
  for (const row of table.split('\n')) {
    const [, name, current, update] = row.split('|').map((cell) => cell.trim())
    if (name === undefined || update === undefined || name === 'Package') continue
    if (current === update) continue
    names.add(name.replace(/ \(dev\)$/, ''))
  }
  return [...names]
}

/** `bun outdated`'s table as rows keyed by its lower-cased header (`package`, `current`, `update`, …). */
export function outdatedRows(table: string): Record<string, string>[] {
  let header: string[] | undefined
  const rows: Record<string, string>[] = []
  for (const line of table.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|')) continue
    const cells = trimmed
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((c) => c.trim())
    if (!header) {
      if (cells[0] === 'Package') header = cells.map((h) => h.toLowerCase())
      continue
    }
    if (cells.every((c) => /^[-:]*$/.test(c))) continue
    const keys = header
    rows.push(Object.fromEntries(keys.map((h, i) => [h, cells[i] ?? ''])))
  }
  return rows
}

export interface OpenManifest {
  readonly path: string
  readonly manifest: PackageManifest
}

export interface PlannedEdit {
  readonly path: string
  readonly name: string
  readonly change: RangeChange
}

/** Bump `name` to `latest` wherever the workspace declares its version. Edits in place, so two
 *  packages that share one file (the catalog) both survive the write. */
export function planEdits(files: readonly OpenManifest[], name: string, latest: string): PlannedEdit[] {
  return files.flatMap(({ path, manifest }) => {
    const inCatalog = setCatalogRange(manifest, name, latest)
    const changes = [
      ...(inCatalog === undefined ? [] : [inCatalog]),
      ...setDeclaredRange(manifest, name, latest),
    ]
    return changes.map((change) => ({ path, name, change }))
  })
}

async function latestVersion(name: string): Promise<string> {
  const registry = (process.env.npm_config_registry ?? 'https://registry.npmjs.org').replace(/\/$/, '')
  const res = await fetch(`${registry}/${name.replace('/', '%2f')}/latest`)
  if (!res.ok) throw new Error(`Registry lookup failed for ${name}: ${res.status} ${res.statusText}`)
  const body = (await res.json()) as { version?: unknown }
  if (typeof body.version !== 'string') throw new Error(`Registry returned no version for ${name}`)
  return body.version
}

export default defineCommand({
  description: 'List or update npm dependencies across the workspace (catalog-aware)',
  group: 'Setup',
  examples: [
    'kit deps                     # list everything with a newer version',
    'kit deps update              # newest versions the declared ranges allow (bun.lock only)',
    'kit deps latest wrangler     # rewrite ranges to latest (catalog entry first), then install',
    'kit deps latest wrangler api # no root package.json: in the api target only',
  ].join('\n'),
  async run(ctx) {
    const { requireProject } = await import('../cli/command')
    const { ExitCode, KitError } = await import('../lib/errors')
    const { root, config } = requireProject(ctx)
    const all = depsScope(root, config)
    // bun only: a directory another package manager installs is not kit's to update.
    const scope: DepsScope = {
      ...all,
      dirs: all.dirs.filter((d) => detectPackageManager(join(root, d.dir), root) === 'bun'),
    }
    if (!scope.dirs.length) {
      throw new KitError(
        all.dirs.length ? 'kit deps supports bun workspaces only' : 'No package.json to check',
        all.dirs.length
          ? undefined
          : 'kit deps reads the root package.json, or each target directory that has one',
        ExitCode.usage,
      )
    }
    const [first, ...others] = ctx.positionals
    const sub = first === 'update' || first === 'latest' ? first : undefined
    const { dirs, rest } = narrowDirs(scope, sub ? others : ctx.positionals)
    const run: DepsRun = { ctx, root, perDir: scope.perDir, dirs: dirs.map((d) => d.dir) }
    switch (sub) {
      case undefined:
        if (rest.length) {
          const targets = scope.dirs.flatMap((d) => d.names)
          throw new KitError(
            `Unknown deps command "${rest[0]}"`,
            scope.perDir
              ? `Use \`kit deps\`, \`update\` or \`latest\`, or name a target: ${targets.join(', ')}`
              : 'Use `kit deps`, `update` or `latest`',
            ExitCode.usage,
          )
        }
        return await list(run)
      case 'update':
        if (rest.length) {
          throw new KitError(
            'kit deps update takes no package names',
            'To move a range, use `kit deps latest <pkgs…>`',
            ExitCode.usage,
          )
        }
        return await update(run)
      case 'latest':
        if (!rest.length) {
          throw new KitError(
            'kit deps latest needs package names',
            'e.g. `kit deps latest wrangler astro`',
            ExitCode.usage,
          )
        }
        return await latest(run, rest)
    }
  },
})

/** One invocation: the directories it covers, and whether they are reported per directory. */
interface DepsRun {
  readonly ctx: KitContext
  readonly root: string
  readonly perDir: boolean
  /** Repo-relative. */
  readonly dirs: readonly string[]
}

async function list({ ctx, root, perDir, dirs }: DepsRun): Promise<void> {
  const { run, runCapture } = await import('../lib/proc')
  const { emitJson } = await import('../lib/log')
  if (ctx.flags.dryRun) {
    if (ctx.flags.json) emitJson({ dryRun: true, cmd: OUTDATED_CMD, ...(perDir ? { dirs } : {}) })
    else
      for (const dir of dirs)
        ctx.log.step(perDir ? `${OUTDATED_CMD.join(' ')}  (${dir})` : OUTDATED_CMD.join(' '))
    return
  }
  if (ctx.flags.json) {
    const found = []
    for (const dir of dirs) {
      const { code, stdout } = await runCapture(OUTDATED_CMD, { cwd: join(root, dir) })
      found.push({ dir, ok: code === 0, outdated: outdatedRows(stdout), code })
    }
    const failed = found.find((f) => !f.ok)
    if (perDir) {
      emitJson({ ok: !failed, dirs: found.map(({ dir, ok, outdated }) => ({ dir, ok, outdated })) })
    } else emitJson({ ok: !failed, outdated: found[0]!.outdated })
    if (failed) process.exitCode = failed.code
    return
  }
  for (const dir of dirs) {
    if (perDir) ctx.log.step(dir)
    const code = await run(OUTDATED_CMD, { cwd: join(root, dir) })
    if (code !== 0) process.exitCode ||= code
  }
}

interface DirUpdate {
  ok: boolean
  packages: string[]
  cmds?: string[][]
  code: number
}

async function update({ ctx, root, perDir, dirs }: DepsRun): Promise<void> {
  const { emitJson } = await import('../lib/log')
  const done: (DirUpdate & { dir: string })[] = []
  for (const dir of dirs) {
    if (perDir) ctx.log.step(dir)
    done.push({ dir, ...(await updateDir(ctx, join(root, dir))) })
  }
  const failed = done.find((d) => !d.ok)
  if (ctx.flags.json) {
    const doc = ({ ok, packages, cmds }: DirUpdate) => ({ ok, packages, ...(cmds ? { cmds } : {}) })
    if (perDir) {
      emitJson({ dryRun: ctx.flags.dryRun, ok: !failed, dirs: done.map((d) => ({ dir: d.dir, ...doc(d) })) })
    } else emitJson({ dryRun: ctx.flags.dryRun, ...doc(done[0]!) })
  }
  if (failed) process.exitCode = failed.code
}

/**
 * bun.lock and nothing else: naming packages on `bun update` also writes them into the root
 * manifest, so every manifest goes back byte-for-byte and only the lockfile survives. A plain
 * install then re-settles the lockfile against the restored manifests.
 */
async function updateDir(ctx: KitContext, cwd: string): Promise<DirUpdate> {
  const { run, runCapture, runToStderr } = await import('../lib/proc')
  const { onCleanup } = await import('../lib/cleanup')
  // --json: bun's output goes to stderr and the one document comes last.
  const exec = ctx.flags.json ? runToStderr : run
  const listed = await runCapture(OUTDATED_CMD, { cwd })
  if (listed.code !== 0) return { ok: false, packages: [], code: listed.code }
  const names = inRangeOutdated(listed.stdout)
  if (!names.length) {
    ctx.log.success('Every declared range already has its newest match installed')
    return { ok: true, packages: [], code: 0 }
  }
  ctx.log.dim(`in range: ${names.join(', ')}`)
  // Two passes: named packages are the only way to move a member's dependency, yet bun won't move
  // a catalog-backed dependency of the root when named; only the argless form re-resolves those.
  const cmds = [
    ['bun', 'update'],
    ['bun', 'update', ...names],
    ['bun', 'install'],
  ]
  if (ctx.flags.dryRun) {
    if (!ctx.flags.json) for (const c of cmds) ctx.log.step(c.join(' '))
    return { ok: true, packages: names, cmds, code: 0 }
  }
  const before = manifestPaths(cwd).map((path) => ({ path, text: readFileSync(path, 'utf8') }))
  const restore = () => {
    for (const { path, text } of before) writeFileSync(path, text)
  }
  // A forced exit (second Ctrl-C) mid-update must still put the manifests back.
  const off = onCleanup(restore)
  let code = 0
  try {
    for (const cmd of cmds.slice(0, 2)) {
      code = await exec(cmd, { cwd })
      if (code !== 0) break
    }
  } finally {
    off()
    restore()
  }
  if (code === 0) code = await exec(cmds[2]!, { cwd })
  return { ok: code === 0, packages: names, code }
}

async function latest({ ctx, root, perDir, dirs }: DepsRun, names: string[]): Promise<void> {
  const pc = (await import('picocolors')).default
  const { ExitCode, KitError } = await import('../lib/errors')
  const { emitJson } = await import('../lib/log')
  const { run, runToStderr } = await import('../lib/proc')
  // Each directory is a workspace of its own: its root manifest, its members, its catalog.
  const spaces = dirs.map((dir) => {
    const rootManifest = join(root, dir, 'package.json')
    return {
      dir,
      rootManifest,
      files: manifestPaths(join(root, dir)).map((path) => ({ path, manifest: readManifest(path) })),
      pinned: catalogRefs(readManifest(rootManifest)),
    }
  })
  const planned = await Promise.all(
    names.map(async (name) => {
      const version = await latestVersion(name)
      return { name, edits: spaces.flatMap((s) => planEdits(s.files, name, version)) }
    }),
  )
  const undeclared = planned.filter((p) => !p.edits.length).map((p) => p.name)
  if (undeclared.length) {
    const where = !perDir ? 'this workspace' : dirs.length === 1 ? dirs[0]! : 'any of ' + dirs.join(', ')
    throw new KitError(`Not a dependency of ${where}: ${undeclared.join(', ')}`, undefined, ExitCode.usage)
  }
  const edits = planned.flatMap((p) => p.edits)
  const shown = edits.map((e) => ({ ...e, path: relative(root, e.path) || 'package.json' }))
  if (!ctx.flags.json) {
    for (const { path, name, change } of edits) {
      const where = change.field === CATALOG_FIELD ? 'catalog' : `${relative(root, path)} ${change.field}`
      ctx.log.info(`  ${pc.bold(name)}  ${change.from} → ${pc.green(change.to)}  ${pc.dim(where)}`)
    }
  }
  const touched = new Set(edits.map((e) => e.path))
  const changed = spaces.filter((s) => s.files.some((f) => touched.has(f.path)))
  const scoped = perDir ? { dirs: changed.map((s) => s.dir) } : {}
  if (ctx.flags.dryRun) {
    if (ctx.flags.json) emitJson({ dryRun: true, edits: shown, ...scoped })
    return
  }
  let failed = 0
  const restored: string[] = []
  for (const { dir, files, rootManifest, pinned } of changed) {
    for (const { path, manifest } of files) if (touched.has(path)) writeManifest(path, manifest)
    if (perDir) ctx.log.step(`bun install  (${dir})`)
    // --json: bun's output goes to stderr and the one document comes last.
    const code = await (ctx.flags.json ? runToStderr : run)(['bun', 'install'], { cwd: join(root, dir) })
    const manifest = readManifest(rootManifest)
    const repinned = restoreCatalogRefs(manifest, pinned)
    if (repinned.length) {
      writeManifest(rootManifest, manifest)
      ctx.log.dim(`re-pinned to the catalog: ${repinned.join(', ')}`)
      restored.push(...repinned)
    }
    if (code !== 0) failed ||= code
  }
  if (ctx.flags.json) emitJson({ dryRun: false, ok: failed === 0, edits: shown, restored, ...scoped })
  if (failed !== 0) process.exitCode = failed
}
