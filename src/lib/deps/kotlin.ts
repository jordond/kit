import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { ExitCode, KitError } from '../errors'
import { getYamlScalar, wrapperVersion } from '../toolchain'
import { parseToml } from '../toml'
import { defaultRepos, fetchVersions, pickVersions } from './maven'

/**
 * Kotlin-side versions for `kit deps` in a Kotlin toolchain project: what `libs.versions.toml`,
 * each `module.yaml` (and the templates it applies) and the `./kotlin` wrapper declare, resolved
 * against Maven metadata. Listing only; nothing is rewritten.
 */

export interface KotlinDep {
  /** `group:artifact`. */
  name: string
  current: string
  /** Repo-relative file the version is written in. */
  file: string
  /** Where in that file: `versions.room`, `libraries.kermit`, `settings.kotlin.version`, `kotlin_cli_version`, or the raw coordinate. */
  where: string
  /** Repository base URLs to try, in order. Omitted: the defaults. */
  repos?: string[]
}

export interface KotlinDepRow extends KotlinDep {
  /** Newest stable version on the current version's line; undefined when none is published. */
  stable?: string
  /** Newest prerelease on that line, only when it is newer than `stable` (or there is no stable). */
  prerelease?: string
  /** True when `stable` is newer than `current`. */
  outdated: boolean
  /** Lookup failure for this row (HTTP status, not found in any repo). The run carries on. */
  error?: string
}

const rec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

// ---- libs.versions.toml -----------------------------------------------------------------------

/**
 * Libraries and plugins of a version catalog. Entries sharing a `version.ref` give one row
 * (`versions.<ref>`, named after the first user); `[versions]` nothing references are skipped, and
 * so are entries without a version (BOM-managed). A plugin is the marker artifact `<id>:<id>.gradle.plugin`.
 */
export function collectCatalog(text: string, file: string): KotlinDep[] {
  const toml = parseToml(text)
  const versions = rec(toml.versions) ?? {}
  const out: KotlinDep[] = []
  const refs = new Set<string>()

  const add = (name: string, table: string, key: string, spec: unknown) => {
    // `version = "1.0"`, `version.ref = "x"`, or a rich version (`strictly`/`require`/`prefer`).
    const v = rec(spec)?.version
    const rich = rec(v)
    const ref = str(rich?.ref)
    if (ref) {
      const current = str(versions[ref])
      if (current && !refs.has(ref)) {
        refs.add(ref)
        out.push({ name, current, file, where: `versions.${ref}` })
      }
      return
    }
    const current = str(v) ?? str(rich?.strictly) ?? str(rich?.require) ?? str(rich?.prefer)
    if (current) out.push({ name, current, file, where: `${table}.${key}` })
  }

  for (const [key, entry] of Object.entries(rec(toml.libraries) ?? {})) {
    if (typeof entry === 'string') {
      const [g, a, v] = entry.split(':')
      if (g && a && v) out.push({ name: `${g}:${a}`, current: v, file, where: `libraries.${key}` })
      continue
    }
    const e = rec(entry)
    const group = str(e?.group)
    const art = str(e?.name)
    const name = str(e?.module) ?? (group && art ? `${group}:${art}` : undefined)
    if (name) add(name, 'libraries', key, e)
  }

  for (const [key, entry] of Object.entries(rec(toml.plugins) ?? {})) {
    if (typeof entry === 'string') {
      const i = entry.lastIndexOf(':')
      if (i > 0) {
        const id = entry.slice(0, i)
        out.push({
          name: `${id}:${id}.gradle.plugin`,
          current: entry.slice(i + 1),
          file,
          where: `plugins.${key}`,
        })
      }
      continue
    }
    const e = rec(entry)
    const id = str(e?.id)
    if (id) add(`${id}:${id}.gradle.plugin`, 'plugins', key, e)
  }
  return out
}

// ---- module.yaml and templates ----------------------------------------------------------------

/** `settings.<path>.version` keys whose version is a published artifact, and that artifact. */
const SETTING_ARTIFACTS: { path: string[]; name: string }[] = [
  { path: ['kotlin', 'version'], name: 'org.jetbrains.kotlin:kotlin-stdlib' },
  { path: ['compose', 'version'], name: 'org.jetbrains.compose.runtime:runtime' },
  { path: ['ktor', 'version'], name: 'io.ktor:ktor-client-core' },
  { path: ['kotlin', 'serialization', 'version'], name: 'org.jetbrains.kotlinx:kotlinx-serialization-core' },
]

// `group:artifact:version`, not part of a longer token (`$libs.a`, `//a:b:1`, `./x`, URLs never match).
const COORDINATE = /(?<![\w.$/:@-])([A-Za-z][\w.-]*):([A-Za-z0-9][\w.-]*):(\d[\w.+-]*)/g
const indentOf = (line: string) => line.length - line.trimStart().length

/**
 * Versions in one module.yaml or template: the settings keys (also under `settings@android:` and
 * `test-settings:`) and every raw `group:artifact:version` outside `swiftPackage` blocks. Line based,
 * like the rest of kit's YAML handling. A coordinate repeated in one file is one row.
 */
export function collectModuleYaml(text: string, file: string): KotlinDep[] {
  const out: KotlinDep[] = []
  const lines = text.split('\n')

  for (const line of lines) {
    const block = line.match(/^((?:settings|test-settings)(?:@[^\s:]+)?)\s*:\s*$/)?.[1]
    if (!block) continue
    for (const { path, name } of SETTING_ARTIFACTS) {
      const current = getYamlScalar(text, [block, ...path])
      if (current && /^\d/.test(current))
        out.push({ name, current, file, where: `${block}.${path.join('.')}` })
    }
  }

  const seen = new Set<string>()
  let skipBelow = -1 // inside a swiftPackage block: lines indented deeper than this column
  for (const raw of lines) {
    if (raw.trim() === '') continue
    if (skipBelow >= 0) {
      if (indentOf(raw) > skipBelow) continue
      skipBelow = -1
    }
    const line = raw.replace(/(^|\s)#.*$/, '')
    const swift = line.search(/\bswiftPackage\s*:/)
    if (swift >= 0) {
      skipBelow = swift
      continue
    }
    for (const m of line.matchAll(COORDINATE)) {
      const key = m[0]
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ name: `${m[1]}:${m[2]}`, current: m[3]!, file, where: key })
    }
  }
  return out
}

/** Entries of the top-level list or flow list `key` (`modules`, `apply`), unquoted. */
export function yamlList(text: string, key: string): string[] {
  const lines = text.split('\n')
  const i = lines.findIndex((l) => new RegExp(`^["']?${key}["']?\\s*:`).test(l))
  if (i < 0) return []
  const unq = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, '$2')
  const inline = lines[i]!.replace(/^[^:]*:/, '')
    .replace(/(^|\s)#.*$/, '')
    .trim()
  if (inline.startsWith('['))
    return inline
      .replace(/^\[|\]$/g, '')
      .split(',')
      .map(unq)
      .filter(Boolean)
  const out: string[] = []
  for (const l of lines.slice(i + 1)) {
    if (l.trim() === '' || l.trimStart().startsWith('#')) continue
    const m = l.match(/^\s*-\s+(.*)$/)
    if (!m) break
    out.push(unq(m[1]!.replace(/(^|\s)#.*$/, '')))
  }
  return out.filter(Boolean)
}

const SKIP_DIRS = new Set(['node_modules', 'build', '.git', '.gradle', '.kotlin'])

/** Directories under `base` matching `pattern` (`/`-separated; `*` within a segment, `**` any depth). */
export function expandGlob(base: string, pattern: string): string[] {
  const walk = (dir: string, segs: string[]): string[] => {
    if (segs.length === 0) return [dir]
    const [seg, ...rest] = segs as [string, ...string[]]
    const subdirs = () => {
      try {
        return readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && !SKIP_DIRS.has(d.name) && !d.name.startsWith('.'))
          .map((d) => d.name)
          .sort()
      } catch {
        return []
      }
    }
    if (seg === '**') return [...walk(dir, rest), ...subdirs().flatMap((d) => walk(join(dir, d), segs))]
    if (!seg.includes('*')) return existsSync(join(dir, seg)) ? walk(join(dir, seg), rest) : []
    const re = new RegExp(
      `^${seg
        .split('*')
        .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('[^/]*')}$`,
    )
    return subdirs()
      .filter((d) => re.test(d))
      .flatMap((d) => walk(join(dir, d), rest))
  }
  return [
    ...new Set(
      walk(
        base,
        pattern
          .replace(/^\.\//, '')
          .split('/')
          .filter((s) => s !== '' && s !== '.'),
      ),
    ),
  ]
}

/** module.yaml files of the project: the `project.yaml` modules (globs expanded), or a root module.yaml without any. */
export function moduleFiles(toolchainRoot: string): string[] {
  const project = join(toolchainRoot, 'project.yaml')
  const patterns = existsSync(project) ? yamlList(readFileSync(project, 'utf8'), 'modules') : []
  const dirs = patterns.length ? patterns.flatMap((p) => expandGlob(toolchainRoot, p)) : [toolchainRoot]
  return [...new Set(dirs.map((d) => join(d, 'module.yaml')))].filter((f) => existsSync(f))
}

// ---- wrapper ----------------------------------------------------------------------------------

/** The wrapper's default `KOTLIN_CLI_DOWNLOAD_ROOT` (`${KOTLIN_CLI_DOWNLOAD_ROOT:-<url>}`), if any. */
export function wrapperDownloadRoot(text: string): string | undefined {
  return text
    .match(/KOTLIN_CLI_DOWNLOAD_ROOT="\$\{KOTLIN_CLI_DOWNLOAD_ROOT:-([^}"\s]+)\}"/)?.[1]
    ?.replace(/\/+$/, '')
}

/**
 * Where the wrapper downloads its dist from, the way the script builds `kotlin_cli_url`:
 * `<root>/org/jetbrains/kotlin/kotlin-cli/<v>/kotlin-cli-<v>-dist.tgz`. `KOTLIN_CLI_DOWNLOAD_ROOT`
 * in `env` beats the script's own default, as it does for the script.
 */
export function wrapperDistUrl(text: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const version = wrapperVersion(text)
  const root = (env.KOTLIN_CLI_DOWNLOAD_ROOT || undefined)?.replace(/\/+$/, '') ?? wrapperDownloadRoot(text)
  if (!version || !root) return undefined
  return `${root}/org/jetbrains/kotlin/kotlin-cli/${version}/kotlin-cli-${version}-dist.tgz`
}

/**
 * Write the dist's checksum into a wrapper: `kotlin_cli_sha256=` in the shell script; in
 * `kotlin.bat` (`bat`) the `set kotlin_cli_sha256=` and `set kotlin_cli_version=` lines, CRLF kept.
 */
export function setWrapperChecksum(text: string, sha: string, version: string, bat: boolean): string {
  const shaLine = bat ? /^set kotlin_cli_sha256=.*$/m : /^kotlin_cli_sha256=.*$/m
  if (!shaLine.test(text)) {
    throw new KitError(
      `No ${bat ? 'set ' : ''}kotlin_cli_sha256= line in the ${bat ? 'kotlin.bat' : 'kotlin'} wrapper`,
      'Restore the wrapper from the Kotlin Toolchain release; it declares the checksum next to the version',
      ExitCode.config,
    )
  }
  // `$` stops before `\n`, so the `\r` of a CRLF line is part of `.*`: capture it back.
  let out = text.replace(
    bat ? /^set kotlin_cli_sha256=[^\r\n]*/m : /^kotlin_cli_sha256=[^\r\n]*/m,
    () => `${bat ? 'set ' : ''}kotlin_cli_sha256=${sha}`,
  )
  if (bat) out = out.replace(/^set kotlin_cli_version=[^\r\n]*/m, () => `set kotlin_cli_version=${version}`)
  return out
}

export function collectWrapper(text: string, file: string): KotlinDep[] {
  const current = wrapperVersion(text)
  if (!current) return []
  const root = wrapperDownloadRoot(text)
  return [
    {
      name: 'org.jetbrains.kotlin:kotlin-cli',
      current,
      file,
      where: 'kotlin_cli_version',
      ...(root ? { repos: [root] } : {}),
    },
  ]
}

// ---- collect ----------------------------------------------------------------------------------

const posix = (p: string) => p.split(sep).join('/')

/** Every version the toolchain project declares. Reads files only, no network. `toolchainRoot` is absolute. */
export function collectKotlinDeps(root: string, toolchainRoot: string): KotlinDep[] {
  const rel = (abs: string) => posix(relative(root, abs))
  const out: KotlinDep[] = []

  const catalog = join(toolchainRoot, 'libs.versions.toml')
  if (existsSync(catalog)) out.push(...collectCatalog(readFileSync(catalog, 'utf8'), rel(catalog)))

  // A file (module.yaml or template) is read once even when several modules apply it.
  const seen = new Set<string>()
  const visit = (abs: string) => {
    const path = resolve(abs)
    if (seen.has(path) || !existsSync(path) || !statSync(path).isFile()) return
    seen.add(path)
    const text = readFileSync(path, 'utf8')
    out.push(...collectModuleYaml(text, rel(path)))
    for (const t of yamlList(text, 'apply')) visit(resolve(dirname(path), t))
  }
  for (const f of moduleFiles(toolchainRoot)) visit(f)

  const wrapper = join(toolchainRoot, 'kotlin')
  if (existsSync(wrapper)) out.push(...collectWrapper(readFileSync(wrapper, 'utf8'), rel(wrapper)))
  return out
}

// ---- resolve ----------------------------------------------------------------------------------

const CONCURRENCY = 8

/** `KIT_MAVEN_REPOS` (comma-separated base URLs), when set. */
function envRepos(): string[] | undefined {
  const list = (process.env.KIT_MAVEN_REPOS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return list.length ? list : undefined
}

/**
 * Resolve against Maven metadata. Repos per dep: its own `repos`, else `opts.repos`, else
 * `KIT_MAVEN_REPOS`, else Central and Google Maven (Google first for Android groups). Lookups are
 * shared per name and repos, at most 8 at once. A failed lookup sets `error` on its rows.
 */
export async function resolveKotlinDeps(
  deps: KotlinDep[],
  opts: { fetch?: typeof fetch; repos?: string[] } = {},
): Promise<KotlinDepRow[]> {
  const fetchFn = opts.fetch ?? fetch
  const custom = opts.repos?.length ? opts.repos : envRepos()
  const reposOf = (d: KotlinDep) => d.repos ?? custom ?? defaultRepos(d.name)

  const lookups = new Map<string, Promise<Awaited<ReturnType<typeof fetchVersions>>>>()
  const queue: (() => Promise<void>)[] = []
  for (const d of deps) {
    const repos = reposOf(d)
    const key = `${d.name}\n${repos.join(',')}`
    if (lookups.has(key)) continue
    lookups.set(
      key,
      new Promise((done) => {
        queue.push(async () => done(await fetchVersions(d.name, repos, fetchFn)))
      }),
    )
  }
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) await job()
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker))

  return Promise.all(
    deps.map(async (d): Promise<KotlinDepRow> => {
      const found = await lookups.get(`${d.name}\n${reposOf(d).join(',')}`)!
      if ('error' in found) return { ...d, outdated: false, error: found.error }
      const picked = pickVersions(d.current, found.versions)
      if (!picked) return { ...d, outdated: false, error: `cannot read version ${d.current}` }
      return { ...d, ...picked }
    }),
  )
}
