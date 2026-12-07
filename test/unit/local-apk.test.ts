import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configSchema } from '../../src/config/schema'
import { signToolchainApk, toolchainApk } from '../../src/lib/release/local-apk'
import { resetSecrets } from '../../src/lib/secrets'

const YAML = `product: android/app

settings:
  android:
    namespace: app.example
    versionName: "1.4.0"
`
const config = configSchema.parse({
  name: 'X',
  toolchain: { root: '.' },
  targets: { app: { kind: 'kotlin', dir: '.' } },
  release: { android: { packageName: 'app.example', module: 'androidApp' } },
})
const NAMES = ['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_ALIAS', 'ANDROID_KEYSTORE_PASSWORD']
const saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]))
let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kit-local-apk-'))
  mkdirSync(join(dir, 'androidApp'))
  file = join(dir, 'androidApp', 'module.yaml')
  writeFileSync(file, YAML)
  process.env.ANDROID_KEYSTORE_BASE64 = Buffer.from('keystore-bytes').toString('base64')
  process.env.ANDROID_KEYSTORE_ALIAS = 'upload-alias'
  process.env.ANDROID_KEYSTORE_PASSWORD = 'hunter2-password'
})
afterEach(() => {
  for (const n of NAMES) {
    if (saved[n] === undefined) delete process.env[n]
    else process.env[n] = saved[n]
  }
  resetSecrets()
  rmSync(dir, { recursive: true, force: true })
})

describe('signToolchainApk', () => {
  test('sets signing with an absolute properties file, leaves versionName, hides the password', () => {
    const restore = signToolchainApk(dir, config)
    const patched = readFileSync(file, 'utf8')
    expect(patched).toContain('versionName: "1.4.0"')
    expect(patched).not.toContain('versionCode')
    expect(patched).toMatch(/signing:\n\s+enabled: true\n\s+propertiesFile: "\//)
    expect(patched).not.toContain('hunter2-password')
    expect(patched).not.toContain('upload-alias')
    expect(patched).not.toContain(process.env.ANDROID_KEYSTORE_BASE64!)
    restore()
  })

  test('restore returns the exact original bytes', () => {
    signToolchainApk(dir, config)()
    expect(readFileSync(file, 'utf8')).toBe(YAML)
  })

  test.each(NAMES)('a missing %s is named and module.yaml is untouched', (name) => {
    process.env[name] = ''
    expect(() => signToolchainApk(dir, config)).toThrow(`Missing release secrets: ${name}`)
    expect(readFileSync(file, 'utf8')).toBe(YAML)
  })
})

describe('toolchainApk', () => {
  test('the newest .apk of the release task, repo-relative; undefined when none', () => {
    expect(toolchainApk(dir, config)).toBeUndefined()
    const task = join(dir, 'build/tasks/_androidApp_buildAndroidRelease')
    mkdirSync(task, { recursive: true })
    expect(toolchainApk(dir, config)).toBeUndefined()
    writeFileSync(join(task, 'app-release.apk'), 'x')
    expect(toolchainApk(dir, config)).toBe('build/tasks/_androidApp_buildAndroidRelease/app-release.apk')
  })
})
