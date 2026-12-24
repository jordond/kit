import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { defineCommand, type KitContext } from '../cli/command'
import { installDir } from '../config/load'
import type { KitConfig } from '../config/schema'
import { KIT_TARGET } from '../lib/kit-target'
import { detectPackageManager, installDirOf, packageScripts } from '../lib/pm'
import { isWorker, readWranglerConfig } from '../lib/worker'

/**
 * `kit deps [update|latest|wrapper]`, ported from brewd `cli deps` (+ `lib/manifests.ts`). What is out of
 * date across the bun workspace, and the two ways to move: `update` stays inside the declared
 * ranges (bun.lock only), `latest` rewrites the ranges themselves, the catalog entry first.
 * Both defend the root manifest's `catalog:` references, which `bun update` unpins.
 *
 * A repo with no root package.json (a Kotlin toolchain app, whose packages install per directory)
 * has no workspace to ask: the same three commands then run in each target directory that has a
 * package.json and in kit's install dir, and a target name narrows the run.
 *
 * A Kotlin toolchain app also gets its Kotlin versions listed (src/lib/deps/kotlin.ts). That side
 * is read-only: `update` and `latest` change npm packages alone. `kit deps wrapper` is the one
 * Kotlin write: it downloads the pinned toolchain dist and writes its checksum into the wrapper
 * (src/lib/deps/wrapper.ts).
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

/**
 * A spec that points somewhere (`catalog:`, `workspace:`, `npm:`, `file:`, a URL, a path, `user/repo`)
 * instead of naming versions. No semver range contains `:` or `/`.
 */
function isReference(spec: string): boolean {
  return /[:/]/.test(spec)
}

/** Bump the catalog entry for `name`, unless it has none or the entry is a reference. */
export function setCatalogRange(
  manifest: PackageManifest,
  name: string,
  latest: string,
): RangeChange | undefined {
  const catalog = catalogOf(manifest)
  const current = catalog?.[name]
  if (catalog === undefined || current === undefined || isReference(current)) return undefined
  const to = nextRange(current, latest)
  catalog[name] = to
  return { field: CATALOG_FIELD, from: current, to }
}

/** Every field of one manifest that names `name` with a literal range. References are left alone. */
export function setDeclaredRange(manifest: PackageManifest, name: string, latest: string): RangeChange[] {
  const changes: RangeChange[] = []
  for (const field of DEPENDENCY_FIELDS) {
    const declared = manifest[field]
    const current = declared?.[name]
    if (declared === undefined || current === undefined || isReference(current)) continue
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
): { dirs: readonly DepsDir[]; rest: string[]; narrowed: boolean } {
  if (!scope.perDir) return { dirs: scope.dirs, rest: [...words], narrowed: false }
  const named = (d: DepsDir, w: string) => d.names.includes(w) || d.dir === w
  const rest = words.filter((w) => !scope.dirs.some((d) => named(d, w)))
  const picked = scope.dirs.filter((d) => words.some((w) => named(d, w)))
  return { dirs: picked.length ? picked : scope.dirs, rest, narrowed: picked.length > 0 }
}

/** The nearest directory at or above `dir` (never the root) that has a package.json. */
function manifestDirOf(dir: string, exists: (repoPath: string) => boolean): string | undefined {
  for (let d = join(dir, '.'); d !== '.' && dirname(d) !== d; d = dirname(d)) {
    if (exists(join(d, 'package.json'))) return d
  }
  return undefined
}

// ── duplicates ───────────────────────────────────────────────────────────────

/** A package bun.lock resolves twice: at the top level, and again under a dependent on another version. */
export interface NestedCopy {
  readonly name: string
  /** The top-level version. */
  readonly version: string
  readonly nested: { parent: string; version: string }[]
}

/**
 * Copies of `names` that bun.lock keeps under a dependent on a version other than the top-level
 * one (`"astro/vite": ["vite@7.3.0", …]` next to `"vite": ["vite@8.0.1", …]`). After an update
 * that is how a package stays on its old version for part of the tree. Line based: bun.lock is
 * JSON with trailing commas, one package per line.
 */
export function nestedCopies(lock: string, names: readonly string[]): NestedCopy[] {
  // A key is a path of package names; a scoped name is two `/`-separated parts.
  const segments = (key: string) => key.match(/(?:@[^/]+\/)?[^/]+/g) ?? []
  const found = new Map<string, { top?: string; nested: { parent: string; version: string }[] }>()
  for (const line of lock.split('\n')) {
    const m = line.match(/^\s+"([^"]+)":\s*\["([^"]+)"/)
    if (!m) continue
    const path = segments(m[1]!)
    const name = path.at(-1)!
    if (!names.includes(name)) continue
    const version = m[2]!.slice(m[2]!.lastIndexOf('@') + 1)
    const entry = found.get(name) ?? { nested: [] }
    if (path.length === 1) entry.top = version
    else entry.nested.push({ parent: path.slice(0, -1).join('/'), version })
    found.set(name, entry)
  }
  return names.flatMap((name) => {
    const entry = found.get(name)
    const nested = entry?.nested.filter((n) => n.version !== entry.top) ?? []
    return entry?.top !== undefined && nested.length ? [{ name, version: entry.top, nested }] : []
  })
}

/** Warn about the packages just moved in `cwd` that its bun.lock still resolves twice. */
function warnNestedCopies(ctx: KitContext, cwd: string, dir: string, names: readonly string[]): NestedCopy[] {
  const lock = join(cwd, 'bun.lock')
  if (!names.length || !existsSync(lock)) return []
  const copies = nestedCopies(readFileSync(lock, 'utf8'), names)
  for (const { name, version, nested } of copies) {
    const kept = nested.map((n) => `${n.parent} keeps ${n.version}`).join(', ')
    ctx.log.warn(`${name} ${version} is installed twice in ${join(dir, 'bun.lock')}: ${kept}`)
    ctx.log.dim(`  › bun why ${name}  (in ${dir})`)
  }
  return copies
}

// ── after a change ───────────────────────────────────────────────────────────

/** A command owed to a target because `kit deps` changed a package it installs. */
export interface AfterStep {
  readonly target: string
  /** Repo-relative directory it runs in: the target's `dir`. */
  readonly dir: string
  /** The command as a person types it in `dir`. */
  readonly shown: string
  /** Absent when kit only names the command: there is no script of the repo's to trust with the flags. */
  readonly cmd?: string[]
}

/**
 * The script that writes a Worker's generated types: one that runs `wrangler types` without
 * `--check`, whatever it is called. Its flags decide what the committed file holds, so it is the
 * only safe way to regenerate.
 */
export function wranglerTypesScript(scripts: Record<string, string> | undefined): string | undefined {
  return Object.keys(scripts ?? {}).find(
    (name) => /\bwrangler\s+types\b/.test(scripts![name]!) && !/--check\b/.test(scripts![name]!),
  )
}

/**
 * What to run once packages moved. `changed` maps an install directory to the packages kit moved
 * there. A target's `afterDeps` commands run after any change in its install directory. Without
 * one, a Worker target whose wrangler moved gets its types script, or the command to type when it
 * has none; that default applies per directory only (a workspace root gets explicit hooks alone).
 */
export function planAfter(
  root: string,
  config: Pick<KitConfig, 'targets'>,
  scope: DepsScope,
  changed: ReadonlyMap<string, readonly string[]>,
): AfterStep[] {
  const steps: AfterStep[] = []
  const add = (step: AfterStep) => {
    if (!steps.some((s) => s.dir === step.dir && s.shown === step.shown)) steps.push(step)
  }
  for (const [target, t] of Object.entries(config.targets ?? {})) {
    const at = scope.perDir ? scope.dirs.find((d) => d.names.includes(target))?.dir : '.'
    const packages = at === undefined ? undefined : changed.get(at)
    if (!packages?.length || t.afterDeps === false) continue
    const dir = join(t.dir, '.')
    if (t.afterDeps !== undefined) {
      for (const shown of [t.afterDeps].flat()) add({ target, dir, shown, cmd: ['sh', '-c', shown] })
      continue
    }
    if (!scope.perDir || !packages.includes('wrangler') || !isWorker(root, t)) continue
    const script = wranglerTypesScript(packageScripts(join(root, dir)))
    if (script) add({ target, dir, shown: `bun run ${script}`, cmd: ['bun', 'run', script] })
    else if (readWranglerConfig(join(root, dir))) add({ target, dir, shown: 'bun x wrangler types' })
  }
  return steps
}

interface AfterResult {
  target: string
  dir: string
  cmd: string
  ran: boolean
  ok?: boolean
}

/** Run the steps in order; a step with no command is printed for the person to run. */
async function runAfter(ctx: KitContext, root: string, steps: readonly AfterStep[]): Promise<AfterResult[]> {
  const { run, runToStderr } = await import('../lib/proc')
  const results: AfterResult[] = []
  for (const { target, dir, shown, cmd } of steps) {
    const base = { target, dir, cmd: shown }
    if (!cmd) {
      ctx.log.warn(`wrangler changed in ${dir} and no script regenerates its types`)
      ctx.log.dim(`  › cd ${dir} && ${shown}`)
      results.push({ ...base, ran: false })
    } else if (ctx.flags.dryRun) {
      if (!ctx.flags.json) ctx.log.step(`${shown}  (${dir})`)
      results.push({ ...base, ran: false })
    } else {
      ctx.log.step(`${shown}  (${dir})`)
      const code = await (ctx.flags.json ? runToStderr : run)(cmd, { cwd: join(root, dir) })
      if (code !== 0) {
        ctx.log.error(`${shown} failed in ${dir}`, `cd ${dir} && ${shown}`)
        process.exitCode ||= code
      }
      results.push({ ...base, ran: true, ok: code === 0 })
    }
  }
  return results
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
    // bun 1.4 rules off each row with a row of dashes, one cell per column.
    if (/^-+$/.test(name)) continue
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
    "kit deps wrapper             # write the pinned Kotlin toolchain's checksum to kotlin and kotlin.bat",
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
    const [first, ...others] = ctx.positionals
    // `wrapper` writes the Kotlin wrapper's checksum; a Kotlin-only repo has no package.json to check.
    if (first === 'wrapper') {
      if (others.length) {
        throw new KitError('kit deps wrapper takes no arguments', undefined, ExitCode.usage)
      }
      const { depsWrapper } = await import('../lib/deps/wrapper')
      return await depsWrapper(ctx, root, config)
    }
    const sub = first === 'update' || first === 'latest' ? first : undefined
    const words = sub ? others : ctx.positionals
    // The Kotlin side of a toolchain app. Per directory, its `kotlin` targets name it.
    const toolchain = config.toolchain ? resolve(root, config.toolchain.root) : undefined
    const kotlinNames =
      toolchain && scope.perDir
        ? Object.keys(config.targets).filter((n) => config.targets[n]!.kind === 'kotlin')
        : []
    const kotlinNamed = words.some((w) => kotlinNames.includes(w))
    const picked = narrowDirs(
      scope,
      words.filter((w) => !kotlinNames.includes(w)),
    )
    const { rest } = picked
    if (sub && kotlinNamed) {
      throw new KitError(
        `kit deps ${sub} changes npm packages only`,
        '`kit deps` lists Kotlin versions; `kit deps wrapper` writes the wrapper checksum',
        ExitCode.usage,
      )
    }
    // Naming only the Kotlin side leaves no directory to ask bun about.
    const dirs = kotlinNamed && !picked.narrowed ? [] : picked.dirs
    const kotlin = toolchain !== undefined && !sub && (kotlinNamed || !picked.narrowed)
    if (!dirs.length && !(kotlin && !rest.length)) {
      const none = !all.dirs.length
      throw new KitError(
        none ? 'No package.json to check' : 'kit deps supports bun workspaces only',
        none
          ? toolchain
            ? '`kit deps` lists Kotlin versions; `kit deps wrapper` writes the wrapper checksum'
            : 'kit deps reads the root package.json, or each target directory that has one'
          : undefined,
        ExitCode.usage,
      )
    }
    const run: DepsRun = {
      ctx,
      root,
      perDir: scope.perDir,
      dirs: dirs.map((d) => d.dir),
      toolchain: kotlin ? toolchain : undefined,
      after: (changed) => runAfter(ctx, root, planAfter(root, config, scope, changed)),
    }
    switch (sub) {
      case undefined:
        if (rest.length) {
          const targets = [...scope.dirs.flatMap((d) => d.names), ...kotlinNames]
          throw new KitError(
            `Unknown deps command "${rest[0]}"`,
            scope.perDir
              ? `Use \`kit deps\`, \`update\`, \`latest\` or \`wrapper\`, or name a target: ${targets.join(', ')}`
              : 'Use `kit deps`, `update`, `latest` or `wrapper`',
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
  /** Absolute toolchain root when this run also lists the Kotlin versions. */
  readonly toolchain?: string
  /** Run what the targets are owed for the packages moved in each directory. */
  readonly after: (changed: ReadonlyMap<string, readonly string[]>) => Promise<AfterResult[]>
}

async function list({ ctx, root, perDir, dirs, toolchain }: DepsRun): Promise<void> {
  const { run, runCapture } = await import('../lib/proc')
  const { emitJson } = await import('../lib/log')
  const { collectKotlinDeps, resolveKotlinDeps } = await import('../lib/deps/kotlin')
  const declared = toolchain === undefined ? undefined : collectKotlinDeps(root, toolchain)
  if (ctx.flags.dryRun) {
    if (ctx.flags.json) {
      const kotlin = declared ? { kotlin: declared } : {}
      emitJson({ dryRun: true, cmd: OUTDATED_CMD, ...(perDir ? { dirs } : {}), ...kotlin })
      return
    }
    for (const dir of dirs) {
      ctx.log.step(perDir ? `${OUTDATED_CMD.join(' ')}  (${dir})` : OUTDATED_CMD.join(' '))
    }
    if (declared) ctx.log.step(`look up ${declared.length} Kotlin versions in Maven metadata`)
    return
  }
  // Maven lookups run while bun reports; a failed one is a row with an error, never a failed run.
  const resolving = declared ? resolveKotlinDeps(declared) : undefined
  if (ctx.flags.json) {
    const found = []
    for (const dir of dirs) {
      const { code, stdout } = await runCapture(OUTDATED_CMD, { cwd: join(root, dir) })
      found.push({ dir, ok: code === 0, outdated: outdatedRows(stdout), code })
    }
    const failed = found.find((f) => !f.ok)
    const kotlin = resolving ? { kotlin: await resolving } : {}
    if (perDir) {
      const each = found.map(({ dir, ok, outdated }) => ({ dir, ok, outdated }))
      emitJson({ ok: !failed, dirs: each, ...kotlin })
    } else emitJson({ ok: !failed, outdated: found[0]?.outdated ?? [], ...kotlin })
    if (failed) process.exitCode = failed.code
    return
  }
  for (const dir of dirs) {
    if (perDir) ctx.log.step(dir)
    const code = await run(OUTDATED_CMD, { cwd: join(root, dir) })
    if (code !== 0) process.exitCode ||= code
  }
  if (!resolving) return
  ctx.log.step('Kotlin')
  const rows = await resolving
  const shown = ctx.flags.verbose ? rows.filter((r) => !r.error) : rows.filter(kotlinNewer)
  if (shown.length) process.stdout.write(`${kotlinTable(shown)}\n`)
  const failed = rows.filter((r) => r.error)
  for (const r of failed) ctx.log.warn(`${r.name} ${r.current}: ${r.error}  (${r.file}: ${r.where})`)
  const current = rows.length - failed.length - rows.filter(kotlinNewer).length
  ctx.log.dim(`${current} up to date${ctx.flags.verbose ? '' : ' (--verbose lists them)'}`)
}

type KotlinRow = import('../lib/deps/kotlin').KotlinDepRow

/** A row worth showing by default: a newer stable, or a prerelease past it. */
const kotlinNewer = (r: KotlinRow) => !r.error && (r.outdated || r.prerelease !== undefined)

/**
 * Kotlin versions as a table shaped like `bun outdated`'s. `Stable` is blank when the current
 * version is already the newest stable on its line; `Prerelease` is never an update kit suggests.
 */
export function kotlinTable(rows: readonly KotlinRow[]): string {
  const cells = [
    ['Dependency', 'Current', 'Stable', 'Prerelease', 'Declared in'],
    ...rows.map((r) => [
      r.name,
      r.current,
      r.outdated ? (r.stable ?? '') : '',
      r.prerelease ?? '',
      `${r.file}: ${r.where}`,
    ]),
  ]
  const widths = cells[0]!.map((_, i) => Math.max(...cells.map((row) => row[i]!.length)))
  const line = (row: string[]) => `| ${row.map((c, i) => c.padEnd(widths[i]!)).join(' | ')} |`
  const rule = `|${widths.map((w) => '-'.repeat(w + 2)).join('|')}|`
  return [line(cells[0]!), rule, ...cells.slice(1).map(line)].join('\n')
}

interface DirUpdate {
  ok: boolean
  packages: string[]
  cmds?: string[][]
  code: number
}

async function update({ ctx, root, perDir, dirs, after }: DepsRun): Promise<void> {
  const { emitJson } = await import('../lib/log')
  const done: (DirUpdate & { dir: string })[] = []
  for (const dir of dirs) {
    if (perDir) ctx.log.step(dir)
    done.push({ dir, ...(await updateDir(ctx, join(root, dir))) })
  }
  const failed = done.find((d) => !d.ok)
  const duplicates = ctx.flags.dryRun
    ? []
    : done.flatMap((d) =>
        d.ok
          ? warnNestedCopies(ctx, join(root, d.dir), d.dir, d.packages).map((c) => ({ dir: d.dir, ...c }))
          : [],
      )
  const ran = await after(new Map(done.filter((d) => d.ok).map((d) => [d.dir, d.packages])))
  if (ctx.flags.json) {
    const doc = ({ ok, packages, cmds }: DirUpdate) => ({ ok, packages, ...(cmds ? { cmds } : {}) })
    const hooks = { ...(ran.length ? { after: ran } : {}), ...(duplicates.length ? { duplicates } : {}) }
    const ok = !failed && ran.every((r) => r.ok !== false)
    if (perDir) {
      const each = done.map((d) => ({ dir: d.dir, ...doc(d) }))
      emitJson({ dryRun: ctx.flags.dryRun, ok, dirs: each, ...hooks })
    } else emitJson({ dryRun: ctx.flags.dryRun, ...doc(done[0]!), ...(ran.length ? { ok } : {}), ...hooks })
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

async function latest({ ctx, root, perDir, dirs, after }: DepsRun, names: string[]): Promise<void> {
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
    throw new KitError(
      `Not a dependency of ${where}: ${undeclared.join(', ')}`,
      'A package declared by a reference (npm:, file:, catalog:<name>, a git URL) is left alone: edit it in package.json',
      ExitCode.usage,
    )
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
  // The packages each directory's manifests now declare differently: a range already at latest moved nothing.
  const moved = (s: (typeof spaces)[number]) => [
    ...new Set(
      edits
        .filter((e) => e.change.from !== e.change.to && s.files.some((f) => f.path === e.path))
        .map((e) => e.name),
    ),
  ]
  if (ctx.flags.dryRun) {
    const planned = await after(new Map(changed.map((s) => [s.dir, moved(s)])))
    if (ctx.flags.json) {
      emitJson({ dryRun: true, edits: shown, ...scoped, ...(planned.length ? { after: planned } : {}) })
    }
    return
  }
  let failed = 0
  const restored: string[] = []
  const installed = new Map<string, string[]>()
  const duplicates: (NestedCopy & { dir: string })[] = []
  for (const space of changed) {
    const { dir, files, rootManifest, pinned } = space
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
    else {
      installed.set(dir, moved(space))
      const copies = warnNestedCopies(ctx, join(root, dir), dir, moved(space))
      duplicates.push(...copies.map((c) => ({ dir, ...c })))
    }
  }
  const ran = await after(installed)
  if (ctx.flags.json) {
    const ok = failed === 0 && ran.every((r) => r.ok !== false)
    emitJson({
      dryRun: false,
      ok,
      edits: shown,
      restored,
      ...scoped,
      ...(ran.length ? { after: ran } : {}),
      ...(duplicates.length ? { duplicates } : {}),
    })
  }
  if (failed !== 0) process.exitCode = failed
}
