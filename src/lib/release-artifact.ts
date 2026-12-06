import { copyFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { KitConfig } from '../config/schema'
import { releaseAndroidModule } from './module'
import { readVersion } from './release/version'

/** The file name a `release.android.artifact` template makes; `{ext}` is appended when it is absent. */
export function artifactFileName(
  template: string,
  vars: { name: string; version: string },
  ext: string,
): string {
  const out = template.replaceAll('{name}', vars.name).replaceAll('{version}', vars.version)
  return template.includes('{ext}') ? out.replaceAll('{ext}', ext) : `${out}.${ext}`
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Whether `file` is a copy kit made from `template`: the template with a version where `{version}`
 * sits (it starts with a digit, so Gradle's own `app-release` never matches).
 */
function isArtifactCopy(file: string, template: string, name: string, ext: string): boolean {
  const pattern = template
    .split(/(\{name\}|\{version\}|\{ext\})/)
    .map((part) =>
      part === '{name}'
        ? escapeRegex(name)
        : part === '{version}'
          ? '\\d[^/]*'
          : part === '{ext}'
            ? ext
            : escapeRegex(part),
    )
    .join('')
  return new RegExp(`^${pattern}${template.includes('{ext}') ? '' : `\\.${ext}`}$`).test(file)
}

/**
 * The newest release bundle (`outputs/bundle/release/*.aab`) or APK (`outputs/apk/release/*.apk`)
 * of the Gradle release module, repo-relative; undefined when the build left none. A cheap look
 * at two directories, so `kit build --release` can say where the artifact is. Kit's own
 * `release.android.artifact` copies are never the answer: they are newer than what they copy.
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
  const template = config.release?.android?.artifact
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(kind === 'aab' ? '.aab' : '.apk'))
    .filter((f) => !template || !isArtifactCopy(f, template, config.name, kind))
    .map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
  return files[0] ? relative(root, files[0].path) : undefined
}

/**
 * Copy the artifact `path` (repo-relative) to the `release.android.artifact` name beside it and
 * return the copy, repo-relative; undefined when no template is set. A copy, not a rename: Gradle's
 * up-to-date check needs its own file where it left it.
 */
export function copyReleaseArtifact(
  root: string,
  config: KitConfig,
  path: string,
  kind: 'aab' | 'apk',
): string | undefined {
  const template = config.release?.android?.artifact
  if (!template) return undefined
  const version = readVersion(root, config, 'android')
  const to = join(dirname(path), artifactFileName(template, { name: config.name, version }, kind))
  if (to !== path) copyFileSync(resolve(root, path), resolve(root, to))
  return to
}
