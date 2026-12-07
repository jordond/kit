import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { KitConfig } from '../../config/schema'
import { onCleanup } from '../cleanup'
import { ExitCode, KitError } from '../errors'
import { moduleYaml, releaseAndroidModule, requireModule, toolchainTaskDir } from '../module'
import { secretFile } from '../secrets'
import {
  ANDROID_SIGNING,
  getYamlScalar,
  keystoreProperties,
  setYaml,
  toolchainRoot,
  yamlString,
} from '../toolchain'
import { keystoreCreds, registerAmbientSecrets } from './creds'

/** Which key signs a local toolchain APK: the upload key from `ANDROID_KEYSTORE_*`, or the module's own. */
export type SigningSource = 'secrets' | 'module'

const SECRET_NAMES = ['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_ALIAS', 'ANDROID_KEYSTORE_PASSWORD']

/**
 * Refuse a module.yaml that an earlier kit run left patched (killed, or an overlapping run): its
 * signing points into kit's temp dir, and treating it as the original would make the patch permanent.
 */
export function refuseLeftoverSigning(text: string, rel: string): void {
  const file = getYamlScalar(text, [...ANDROID_SIGNING, 'propertiesFile'])
  if (file?.includes('kit-secrets-')) {
    throw new KitError(
      `${rel} still has a signing edit from an earlier kit run (propertiesFile points into a kit temp dir)`,
      `Put it back with \`git checkout -- ${rel}\`, then run again`,
      ExitCode.usage,
    )
  }
}

function releaseModuleFile(root: string, config: KitConfig): { rel: string; path: string } {
  const module = releaseAndroidModule(root, config, 'toolchain')
  if (!module) {
    throw new KitError(
      'A release build needs release.android.module in kit.config.ts',
      "e.g. release: { android: { module: 'mobile/android', packageName: '…' } }",
      ExitCode.config,
    )
  }
  const rel = moduleYaml(requireModule(root, config, module))
  return { rel, path: join(root, rel) }
}

/**
 * Which key a local APK is signed with: the module's own when `ANDROID_KEYSTORE_*` is not set at all
 * and its module.yaml has signing enabled with a properties file; otherwise the secrets (a partial
 * set is left to fail naming what is missing).
 */
export function signingSource(root: string, config: KitConfig): SigningSource {
  if (SECRET_NAMES.some((n) => process.env[n]?.trim())) return 'secrets'
  const text = readFileSync(releaseModuleFile(root, config).path, 'utf8')
  const own =
    getYamlScalar(text, [...ANDROID_SIGNING, 'enabled']) === 'true' &&
    !!getYamlScalar(text, [...ANDROID_SIGNING, 'propertiesFile'])
  return own ? 'module' : 'secrets'
}

/**
 * For a local `kotlin build -v release`: with `ANDROID_KEYSTORE_*` set, point the release module's
 * `module.yaml` signing at the upload key, as `kit release android` does. The returned `restore`
 * rewrites the original bytes (also registered for Ctrl-C). Throws the release's own
 * missing-secrets error before anything is written. Neither version value is touched. Without the
 * secrets and with signing in the module, nothing is written: the module signs with its own key.
 */
export function signToolchainApk(
  root: string,
  config: KitConfig,
): { restore: () => void; signing: SigningSource } {
  registerAmbientSecrets()
  const { rel, path } = releaseModuleFile(root, config)
  const before = readFileSync(path, 'utf8')
  refuseLeftoverSigning(before, rel)
  if (signingSource(root, config) === 'module') return { restore: () => {}, signing: 'module' }
  const keystore = keystoreCreds().KIT_ANDROID_KEYSTORE_FILE!
  const props = secretFile(
    'keystore.properties',
    keystoreProperties(
      keystore,
      process.env.ANDROID_KEYSTORE_ALIAS!.trim(),
      process.env.ANDROID_KEYSTORE_PASSWORD!,
    ),
  )
  const after = setYaml(before, ANDROID_SIGNING, { enabled: 'true', propertiesFile: yamlString(props) }, rel)
  const restore = () => {
    try {
      writeFileSync(path, before)
    } catch (e) {
      throw new KitError(
        `${rel} is left patched: restoring it failed (${e instanceof Error ? e.message : String(e)})`,
        `Put it back with \`git checkout -- ${rel}\``,
      )
    }
  }
  const off = onCleanup(restore)
  writeFileSync(path, after)
  return {
    restore: () => {
      restore()
      off()
    },
    signing: 'secrets',
  }
}

/**
 * The newest `.apk` of the module's `kotlin build -v release` task dir written at or after `since`
 * (ms), repo-relative; undefined when this run wrote none (a stale one is never the answer).
 */
export function toolchainApk(root: string, config: KitConfig, since = 0): string | undefined {
  const module = releaseAndroidModule(root, config, 'toolchain')
  if (!module) return undefined
  const dir = toolchainTaskDir(toolchainRoot(root, config), module, 'buildAndroidRelease')
  if (!existsSync(dir)) return undefined
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.apk'))
    .map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
    .filter((f) => f.mtime >= since)
    .sort((a, b) => b.mtime - a.mtime)
  return files[0] ? relative(root, files[0].path) : undefined
}

const SIG_BLOCK_MAGIC = 'APK Sig Block 42'

/**
 * Whether an APK carries a signature, by content: the v2/v3 `APK Sig Block 42` just before the
 * central directory, or a v1 `META-INF/*.{RSA,DSA,EC}` entry. Builds with minSdk 24 or more are
 * v2/v3 only, so the v1 entry alone is not enough. Not a verification, only "was it signed".
 */
export function isSignedApk(file: string): boolean {
  const buf = readFileSync(file)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return false
  const cd = buf.readUInt32LE(eocd + 16)
  if (cd >= 16 && buf.subarray(cd - 16, cd).toString('latin1') === SIG_BLOCK_MAGIC) return true
  let p = cd
  for (let n = buf.readUInt16LE(eocd + 10); n > 0 && p + 46 <= buf.length; n--) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break
    const nameLen = buf.readUInt16LE(p + 28)
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('latin1')
    if (/^META-INF\/[^/]+\.(RSA|DSA|EC)$/i.test(name)) return true
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32)
  }
  return false
}
