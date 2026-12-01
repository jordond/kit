/**
 * Maven version rules and metadata lookup for `kit deps`: parse a version into a numeric core plus
 * a prerelease marker and a "line" (the qualifiers that are part of the version's identity, such as
 * `-jre` or `-0.6.x-compat`), order versions, and pick the newest stable and prerelease on a line.
 */

export const MAVEN_CENTRAL = 'https://repo1.maven.org/maven2'
export const GOOGLE_MAVEN = 'https://dl.google.com/dl/android/maven2'

export interface ParsedVersion {
  core: number[]
  /** Prerelease marker; undefined for a release. */
  pre?: { kind: string; rank: number; num: number }
  /** Lowercased qualifiers other than the prerelease marker, e.g. `-jre`, `-0.6.x-compat`; '' for none. */
  line: string
  snapshot: boolean
}

// Order of prerelease kinds. Decision: the spec fixes alpha < beta < m < rc; the other markers slot in
// around those (dev/canary/snapshot before alpha, eap/preview/pre between alpha and beta).
const RANK: Record<string, number> = {
  dev: 0,
  canary: 0,
  snapshot: 0,
  alpha: 1,
  eap: 2,
  preview: 2,
  pre: 2,
  beta: 3,
  m: 4,
  rc: 5,
  cr: 5,
}

// A marker, its optional number (`Beta2`, `RC.1`, `dev-1234`), then a separator or the end. A `-`
// number only counts when it ends the token, so `-RC-0.6.x-compat` keeps `0.6.x` in the line.
const MARKER =
  /(?:^|[-._+])(?:(alpha|beta|rc|cr|dev|eap|snapshot|preview|pre|canary)(?:[.-]?(\d+))?|(m)(\d+))(?=$|[-_+])/i

/** undefined when there is no numeric core (`latest`, a range, a date-less word). */
export function parseVersion(version: string): ParsedVersion | undefined {
  const m = version.trim().match(/^(\d+(?:\.\d+)*)([\s\S]*)$/)
  if (!m) return undefined
  const core = m[1]!.split('.').map(Number)
  const rest = m[2]!
  const hit = MARKER.exec(rest)
  if (!hit) return { core, line: rest.toLowerCase(), snapshot: false }
  const kind = (hit[1] ?? hit[3])!.toLowerCase()
  const num = Number(hit[2] ?? hit[4] ?? 0)
  const line = (rest.slice(0, hit.index) + rest.slice(hit.index + hit[0].length)).toLowerCase()
  return { core, pre: { kind, rank: RANK[kind]!, num }, line, snapshot: kind === 'snapshot' }
}

export const isPrerelease = (version: string) => parseVersion(version)?.pre !== undefined

/** Negative, zero or positive. A core `1.0` equals `1.0.0`. Unparseable versions sort by plain string. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return a < b ? -1 : a > b ? 1 : 0
  for (let i = 0; i < Math.max(pa.core.length, pb.core.length); i++) {
    const d = (pa.core[i] ?? 0) - (pb.core[i] ?? 0)
    if (d !== 0) return d
  }
  if (!pa.pre || !pb.pre) return pa.pre ? -1 : pb.pre ? 1 : 0 // a release is above any prerelease of its core
  return pa.pre.rank - pb.pre.rank || pa.pre.num - pb.pre.num
}

export interface Picked {
  stable?: string
  prerelease?: string
  outdated: boolean
}

/**
 * Newest stable and newest prerelease on `current`'s line among `published`. A prerelease is never
 * `stable`, even when `current` is one. `prerelease` is set only when newer than `stable`. Snapshots
 * and unparseable versions are never candidates. undefined when `current` is unparseable.
 */
export function pickVersions(current: string, published: string[]): Picked | undefined {
  const cur = parseVersion(current)
  if (!cur) return undefined
  let stable: string | undefined
  let prerelease: string | undefined
  for (const v of published) {
    const p = parseVersion(v)
    if (!p || p.snapshot || p.line !== cur.line) continue
    if (p.pre) {
      if (!prerelease || compareVersions(v, prerelease) > 0) prerelease = v
    } else if (!stable || compareVersions(v, stable) > 0) stable = v
  }
  if (prerelease && stable && compareVersions(prerelease, stable) <= 0) prerelease = undefined
  return { stable, prerelease, outdated: stable !== undefined && compareVersions(stable, current) > 0 }
}

/** Every `<version>` in a maven-metadata.xml, in file order, without duplicates. */
export function parseMavenMetadata(xml: string): string[] {
  const out: string[] = []
  for (const m of xml.matchAll(/<version>\s*([^<]*?)\s*<\/version>/g)) {
    const v = m[1]!
    if (v && !out.includes(v)) out.push(v)
  }
  return out
}

export const metadataUrl = (repo: string, name: string) => {
  const [group = '', artifact = ''] = name.split(':')
  return `${repo.replace(/\/+$/, '')}/${group.replaceAll('.', '/')}/${artifact}/maven-metadata.xml`
}

/** Default repos, Google first for Android groups. Custom repos are tried exactly as given. */
export function defaultRepos(name: string): string[] {
  return /^(androidx\.|com\.android\.|com\.google\.android\.)/.test(name)
    ? [GOOGLE_MAVEN, MAVEN_CENTRAL]
    : [MAVEN_CENTRAL, GOOGLE_MAVEN]
}

export const TIMEOUT_MS = 10_000

/**
 * Published versions of `name` from the first repo that has it. A 404, another HTTP status or a
 * network failure moves on to the next repo; when none has it the error says why. Never throws.
 */
export async function fetchVersions(
  name: string,
  repos: string[],
  fetchFn: typeof fetch,
): Promise<{ versions: string[] } | { error: string }> {
  let error = 'not found in any repository'
  for (const repo of repos) {
    try {
      const res = await fetchFn(metadataUrl(repo, name), { signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (res.status === 404) continue
      if (!res.ok) {
        error = `HTTP ${res.status} from ${repo}`
        continue
      }
      return { versions: parseMavenMetadata(await res.text()) }
    } catch (e) {
      error = `${repo}: ${e instanceof Error ? e.message : String(e)}`
    }
  }
  return { error }
}
