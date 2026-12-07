import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KitContext } from '../../cli/command'
import type { KitConfig } from '../../config/schema'
import { ExitCode, KitError } from '../errors'
import { emitJson } from '../log'
import { requireWrapper, wrapperVersion } from '../toolchain'
import { setWrapperChecksum, wrapperDistUrl } from './kotlin'

/**
 * `kit deps wrapper`: download the Kotlin Toolchain dist the `kotlin` wrapper pins and write its
 * SHA-256 into `kotlin` and `kotlin.bat`. Renovate moves `kotlin_cli_version`; the checksum is
 * what a version bump leaves stale. The wrapper later trusts what is written, so this is a
 * supply-chain step: https only, no downgrade on a redirect, and the registry's `.sha256` sidecar
 * has to agree with what was downloaded.
 */

/** No bytes for this long aborts the download. */
export const STALL_MS = 60_000
/** The whole download, for a slow link (the dist is hundreds of MB). */
export const TOTAL_MS = 30 * 60_000
const SIDECAR_MS = 30_000
const MAX_REDIRECTS = 5

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** https, or http for a local test server only. */
export function checkDownloadUrl(raw: string): URL {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new KitError(
      `${raw} is not a URL`,
      'KOTLIN_CLI_DOWNLOAD_ROOT must be an https URL',
      ExitCode.config,
    )
  }
  if (u.protocol === 'https:' || (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname))) return u
  throw new KitError(
    `Refusing to download the Kotlin Toolchain over ${u.protocol.replace(':', '')} from ${u.host}`,
    'Use an https download root (KOTLIN_CLI_DOWNLOAD_ROOT, or the wrapper default); http is allowed for localhost only',
    ExitCode.config,
  )
}

/** GET following redirects by hand: each hop must be allowed, and https never drops to http. */
export async function fetchChecked(
  url: string,
  init: RequestInit = {},
  fetchFn: FetchFn = fetch,
): Promise<Response> {
  let current = checkDownloadUrl(url)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchFn(current.href, { ...init, redirect: 'manual' })
    if (res.status < 300 || res.status >= 400) return res
    const location = res.headers.get('location')
    void res.body?.cancel()
    if (!location) throw new KitError(`${current.href} redirected (${res.status}) without a Location`)
    const next = checkDownloadUrl(new URL(location, current).href)
    if (current.protocol === 'https:' && next.protocol === 'http:') {
      throw new KitError(
        `Refusing a redirect from ${current.href} to ${next.href}`,
        'The download would drop from https to http',
        ExitCode.config,
      )
    }
    current = next
  }
  throw new KitError(`Too many redirects from ${url}`)
}

export async function depsWrapper(ctx: KitContext, root: string, config: KitConfig): Promise<void> {
  if (!config.toolchain) {
    throw new KitError(
      'kit deps wrapper needs a Kotlin toolchain',
      'Set toolchain.root in kit.config.ts (the dir holding the `kotlin` wrapper)',
      ExitCode.usage,
    )
  }
  const dir = requireWrapper(root, config)
  const sh = join(dir, 'kotlin')
  const bat = join(dir, 'kotlin.bat')
  const shText = readFileSync(sh, 'utf8')
  const version = wrapperVersion(shText)
  const url = wrapperDistUrl(shText)
  if (!version || !url) {
    throw new KitError(
      `No kotlin_cli_version or KOTLIN_CLI_DOWNLOAD_ROOT default in ${join(config.toolchain.root, 'kotlin')}`,
      'Set KOTLIN_CLI_DOWNLOAD_ROOT to the Maven repository the dist comes from, or restore the wrapper',
      ExitCode.config,
    )
  }
  // The wrapper script itself parses only this charset; the version goes into the URL and kotlin.bat.
  if (!/^[A-Za-z0-9._+-]+$/.test(version)) {
    throw new KitError(
      `kotlin_cli_version "${version}" in ${join(config.toolchain.root, 'kotlin')} is not a version`,
      'Use letters, digits and . _ + - only, as the wrapper script does',
      ExitCode.config,
    )
  }
  checkDownloadUrl(url)
  const files = [sh, ...(existsSync(bat) ? [bat] : [])]
  const shown = files.map((f) => join(config.toolchain!.root, f === sh ? 'kotlin' : 'kotlin.bat'))

  if (ctx.flags.dryRun) {
    if (ctx.flags.json) emitJson({ version, url, changed: [], dryRun: true })
    else {
      ctx.log.step(`would download ${url}`)
      ctx.log.dim(`  and write its sha256 to ${shown.join(', ')}`)
    }
    return
  }

  const quiet = ctx.flags.quiet
  const sha256 = await downloadSha256(url, quiet ? undefined : (m) => ctx.log.dim(m))
  const sidecar = await checkSidecar(url, sha256)
  if (sidecar === 'absent' && !quiet)
    ctx.log.warn(`No ${url}.sha256 on the registry: the checksum is unverified`)

  // Every new content first: a wrapper that cannot take the checksum must leave all of them alone.
  const edits = files.map((f, i) => {
    const before = readFileSync(f, 'utf8')
    return {
      file: f,
      shown: shown[i]!,
      before,
      after: setWrapperChecksum(before, sha256, version, f === bat),
    }
  })
  const changed: string[] = []
  for (const e of edits) {
    if (e.after === e.before) continue
    writeFileSync(e.file, e.after)
    changed.push(e.shown)
  }
  if (ctx.flags.json) {
    emitJson({ version, url, sha256, verified: sidecar === 'match', changed, dryRun: false })
    return
  }
  const short = `${sha256.slice(0, 12)}…`
  if (changed.length) ctx.log.success(`kotlin_cli_sha256 ${short} (${version}) in ${changed.join(', ')}`)
  else ctx.log.success(`kotlin_cli_sha256 is already ${short} for ${version}`)
}

async function downloadSha256(url: string, progress?: (msg: string) => void): Promise<string> {
  const abort = new AbortController()
  const total = setTimeout(() => abort.abort(new Error(`over ${TOTAL_MS / 60_000} minutes`)), TOTAL_MS)
  let stall: ReturnType<typeof setTimeout> | undefined
  const arm = () => {
    clearTimeout(stall)
    stall = setTimeout(() => abort.abort(new Error(`no data for ${STALL_MS / 1000}s`)), STALL_MS)
  }
  try {
    arm()
    const res = await fetchChecked(url, { signal: abort.signal })
    if (res.status !== 200 || !res.body) throw new KitError(`Could not download ${url}: HTTP ${res.status}`)
    const size = Number(res.headers.get('content-length')) || undefined
    const hash = createHash('sha256')
    let got = 0
    let shown = Date.now()
    progress?.(`downloading ${url}${size ? ` (${mb(size)} MB)` : ''}`)
    // Hashed as it streams: the dist is never held in memory.
    for await (const chunk of res.body) {
      arm()
      hash.update(chunk)
      got += chunk.byteLength
      if (progress && Date.now() - shown >= 5000) {
        shown = Date.now()
        progress(`  ${mb(got)}${size ? ` of ${mb(size)}` : ''} MB`)
      }
    }
    progress?.(`  ${mb(got)} MB downloaded`)
    const sha = hash.digest('hex')
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new KitError(`Bad checksum computed for ${url}`)
    return sha
  } catch (e) {
    if (e instanceof KitError) throw e
    const why = abort.signal.aborted
      ? String(abort.signal.reason?.message ?? abort.signal.reason)
      : e instanceof Error
        ? e.message
        : String(e)
    throw new KitError(`Could not download ${url}: ${why}`)
  } finally {
    clearTimeout(total)
    clearTimeout(stall)
  }
}

const mb = (n: number) => (n / 1_048_576).toFixed(0)

/** The registry's `<url>.sha256` against the computed hash. A missing sidecar is `absent`; anything else wrong fails. */
export async function checkSidecar(
  url: string,
  sha: string,
  fetchFn: FetchFn = fetch,
): Promise<'match' | 'absent'> {
  const side = `${url}.sha256`
  let res: Response
  try {
    res = await fetchChecked(side, { signal: AbortSignal.timeout(SIDECAR_MS) }, fetchFn)
  } catch (e) {
    if (e instanceof KitError) throw e
    throw new KitError(`Could not read ${side}: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (res.status === 404) return 'absent'
  if (res.status !== 200) throw new KitError(`Could not read ${side}: HTTP ${res.status}`)
  const published = (await res.text()).trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  if (!/^[0-9a-f]{64}$/.test(published)) throw new KitError(`${side} does not hold a sha256`)
  if (published !== sha) {
    throw new KitError(
      `Checksum mismatch for ${url}: downloaded ${sha}, the registry publishes ${published}`,
      'Nothing was written. Retry; if it persists the download root may be serving something else: do not pin it',
    )
  }
  return 'match'
}
