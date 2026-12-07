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
 * what a version bump leaves stale.
 */

const DOWNLOAD_TIMEOUT_MS = 300_000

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
  const files = [sh, ...(existsSync(bat) ? [bat] : [])]
  const rel = (f: string) => (f === sh ? 'kotlin' : 'kotlin.bat')
  const shown = files.map((f) => join(config.toolchain!.root, rel(f)))

  if (ctx.flags.dryRun) {
    if (ctx.flags.json) emitJson({ version, url, changed: [], dryRun: true })
    else {
      ctx.log.step(`would download ${url}`)
      ctx.log.dim(`  and write its sha256 to ${shown.join(', ')}`)
    }
    return
  }

  const sha256 = await downloadSha256(url)
  const changed: string[] = []
  files.forEach((f, i) => {
    const before = readFileSync(f, 'utf8')
    const after = setWrapperChecksum(before, sha256, version, f === bat)
    if (after === before) return
    writeFileSync(f, after)
    changed.push(shown[i]!)
  })
  if (ctx.flags.json) {
    emitJson({ version, url, sha256, changed, dryRun: false })
    return
  }
  if (changed.length)
    ctx.log.success(`kotlin_cli_sha256 ${sha256.slice(0, 12)}… (${version}) in ${changed.join(', ')}`)
  else ctx.log.success(`kotlin_cli_sha256 is already ${sha256.slice(0, 12)}… for ${version}`)
}

async function downloadSha256(url: string): Promise<string> {
  let res: Response
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  } catch (e) {
    throw new KitError(`Could not download ${url}: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (res.status !== 200 || !res.body) throw new KitError(`Could not download ${url}: HTTP ${res.status}`)
  const hash = createHash('sha256')
  try {
    for await (const chunk of res.body) hash.update(chunk)
  } catch (e) {
    throw new KitError(`Download of ${url} failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  const sha = hash.digest('hex')
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new KitError(`Bad checksum computed for ${url}`)
  return sha
}
