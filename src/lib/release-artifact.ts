import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { KitConfig } from '../config/schema'
import { releaseAndroidModule } from './module'

/**
 * The newest release bundle (`outputs/bundle/release/*.aab`) or APK (`outputs/apk/release/*.apk`)
 * of the Gradle release module, repo-relative; undefined when the build left none. A cheap look
 * at two directories, so `kit build --release` can say where the artifact is.
 */
export function gradleReleaseArtifact(
  root: string,
  config: KitConfig,
  kind: 'aab' | 'apk',
): string | undefined {
  const module = releaseAndroidModule(root, config, 'gradle')
  if (!module) return undefined
  const dir = resolve(root, module.dir, 'build', 'outputs', kind === 'aab' ? 'bundle' : 'apk', 'release')
  if (!existsSync(dir)) return undefined
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(kind === 'aab' ? '.aab' : '.apk'))
    .map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
  return files[0] ? relative(root, files[0].path) : undefined
}
