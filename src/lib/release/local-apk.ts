import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { KitConfig } from '../../config/schema'
import { onCleanup } from '../cleanup'
import { ExitCode, KitError } from '../errors'
import { moduleYaml, releaseAndroidModule, requireModule, toolchainTaskDir } from '../module'
import { secretFile } from '../secrets'
import { ANDROID_SIGNING, keystoreProperties, setYaml, toolchainRoot, yamlString } from '../toolchain'
import { keystoreCreds, registerAmbientSecrets } from './creds'

/**
 * Point the release module's `module.yaml` signing at the upload key from `ANDROID_KEYSTORE_*`, as
 * `kit release android` does, for a local `kotlin build -v release`. Returns the restore: it
 * rewrites the original bytes and is also registered for Ctrl-C. Throws the release's own
 * missing-secrets error before anything is written. Neither version value is touched.
 */
export function signToolchainApk(root: string, config: KitConfig): () => void {
  registerAmbientSecrets()
  const keystore = keystoreCreds().KIT_ANDROID_KEYSTORE_FILE!
  const module = releaseAndroidModule(root, config, 'toolchain')
  if (!module) {
    throw new KitError(
      'A release build needs release.android.module in kit.config.ts',
      "e.g. release: { android: { module: 'mobile/android', packageName: '…' } }",
      ExitCode.config,
    )
  }
  const rel = moduleYaml(requireModule(root, config, module))
  const path = join(root, rel)
  const before = readFileSync(path, 'utf8')
  const props = secretFile(
    'keystore.properties',
    keystoreProperties(
      keystore,
      process.env.ANDROID_KEYSTORE_ALIAS!.trim(),
      process.env.ANDROID_KEYSTORE_PASSWORD!,
    ),
  )
  const after = setYaml(before, ANDROID_SIGNING, { enabled: 'true', propertiesFile: yamlString(props) }, rel)
  const restore = () => writeFileSync(path, before)
  const off = onCleanup(restore)
  writeFileSync(path, after)
  return () => {
    off()
    restore()
  }
}

/** Newest `.apk` of the module's `kotlin build -v release` task dir, repo-relative; undefined when none. */
export function toolchainApk(root: string, config: KitConfig): string | undefined {
  const module = releaseAndroidModule(root, config, 'toolchain')
  if (!module) return undefined
  const dir = toolchainTaskDir(toolchainRoot(root, config), module, 'buildAndroidRelease')
  if (!existsSync(dir)) return undefined
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.apk'))
    .map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
  return files[0] ? relative(root, files[0].path) : undefined
}
