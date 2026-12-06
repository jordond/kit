import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configSchema } from '../../src/config/schema'
import { artifactFileName, copyReleaseArtifact, gradleReleaseArtifact } from '../../src/lib/release-artifact'

const root = mkdtempSync(join(tmpdir(), 'kit-release-artifact-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

mkdirSync(join(root, 'gradle'), { recursive: true })
writeFileSync(join(root, 'gradle/libs.versions.toml'), '[versions]\napp-android = "1.4.2"\n')
const dir = join(root, 'android/build/outputs/bundle/release')
mkdirSync(dir, { recursive: true })

const config = (artifact?: string) =>
  configSchema.parse({
    name: 'whalesay',
    targets: { client: { kind: 'gradle', dir: '.' } },
    gradle: { root: '.' },
    versions: { file: 'gradle/libs.versions.toml', keys: { android: 'app-android' } },
    release: { android: { packageName: 'com.x', module: 'android', ...(artifact ? { artifact } : {}) } },
  })

describe('artifactFileName', () => {
  test('fills the tokens and appends the extension when {ext} is absent', () => {
    const v = { name: 'whalesay', version: '1.4.2' }
    expect(artifactFileName('{name}-{version}', v, 'aab')).toBe('whalesay-1.4.2.aab')
    expect(artifactFileName('{name}_{version}.{ext}', v, 'apk')).toBe('whalesay_1.4.2.apk')
  })
})

describe('release.android.artifact', () => {
  test('copies the newest artifact beside it, keeps the original, and ignores the copy afterwards', () => {
    const c = config('{name}-{version}')
    writeFileSync(join(dir, 'android-release.aab'), 'bundle')
    utimesSync(join(dir, 'android-release.aab'), new Date(1000), new Date(1000))
    const src = gradleReleaseArtifact(root, c, 'aab')!
    expect(src).toBe('android/build/outputs/bundle/release/android-release.aab')
    const copy = copyReleaseArtifact(root, c, src, 'aab')
    expect(copy).toBe('android/build/outputs/bundle/release/whalesay-1.4.2.aab')
    expect(readFileSync(join(root, copy!), 'utf8')).toBe('bundle')
    expect(existsSync(join(root, src))).toBe(true)
    // The copy is newer, yet the lookup still finds Gradle's file.
    expect(gradleReleaseArtifact(root, c, 'aab')).toBe(src)
    // Without a template the copy would be the newest.
    expect(gradleReleaseArtifact(root, config(), 'aab')).toBe(copy!)
  })

  test('no template, no copy', () => {
    expect(copyReleaseArtifact(root, config(), 'x.aab', 'aab')).toBeUndefined()
  })

  test('the schema takes the template', () => {
    expect(config('{name}').release?.android?.artifact).toBe('{name}')
  })
})
