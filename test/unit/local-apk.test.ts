import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configSchema } from '../../src/config/schema'
import {
  isSignedApk,
  refuseLeftoverSigning,
  signToolchainApk,
  signingSource,
  toolchainApk,
} from '../../src/lib/release/local-apk'
import { resetSecrets } from '../../src/lib/secrets'
import { fakeApk } from '../helpers/apk'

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
    const { restore } = signToolchainApk(dir, config)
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
    signToolchainApk(dir, config).restore()
    expect(readFileSync(file, 'utf8')).toBe(YAML)
  })

  test.each(NAMES)('a missing %s is named and module.yaml is untouched', (name) => {
    process.env[name] = ''
    expect(() => signToolchainApk(dir, config)).toThrow(`Missing release secrets: ${name}`)
    expect(readFileSync(file, 'utf8')).toBe(YAML)
  })
})

describe('own signing, leftovers and a failing restore', () => {
  const OWN = `${YAML}    signing:
      enabled: true
      propertiesFile: ./keystore.properties
`
  const clear = () => {
    for (const n of NAMES) delete process.env[n]
  }

  test('no secrets and signing in the module: the module signs, nothing is written', () => {
    writeFileSync(file, OWN)
    clear()
    expect(signingSource(dir, config)).toBe('module')
    const { restore, signing } = signToolchainApk(dir, config)
    expect(signing).toBe('module')
    expect(readFileSync(file, 'utf8')).toBe(OWN)
    restore()
  })

  test('secrets win over the module signing; a partial set fails naming what is missing', () => {
    writeFileSync(file, OWN)
    expect(signingSource(dir, config)).toBe('secrets')
    clear()
    process.env.ANDROID_KEYSTORE_ALIAS = 'upload-alias'
    expect(() => signToolchainApk(dir, config)).toThrow('Missing release secrets: ANDROID_KEYSTORE_BASE64')
  })

  test('neither secrets nor module signing: the missing-secrets error', () => {
    clear()
    expect(() => signToolchainApk(dir, config)).toThrow('Missing release secrets')
  })

  test('a module.yaml left patched by an earlier run is refused, not adopted', () => {
    const left = `${YAML}    signing:\n      enabled: true\n      propertiesFile: "/tmp/kit-secrets-abc/keystore.properties"\n`
    writeFileSync(file, left)
    let hint: string | undefined
    try {
      refuseLeftoverSigning(left, 'androidApp/module.yaml')
    } catch (e) {
      hint = (e as { hint?: string }).hint
    }
    expect(hint).toContain('git checkout -- androidApp/module.yaml')
    expect(() => signToolchainApk(dir, config)).toThrow('earlier kit run')
    expect(readFileSync(file, 'utf8')).toBe(left)
  })

  test('a restore that cannot write names module.yaml and how to put it back', () => {
    const { restore } = signToolchainApk(dir, config)
    chmodSync(file, 0o444)
    try {
      expect(() => restore()).toThrow(/androidApp\/module\.yaml is left patched.*/)
      expect(() => restore()).toThrow()
    } finally {
      chmodSync(file, 0o644)
    }
    restore()
    expect(readFileSync(file, 'utf8')).toBe(YAML)
  })
})

describe('isSignedApk', () => {
  const at = (kind: 'v1' | 'v2' | 'unsigned') => {
    const f = join(dir, `${kind}.apk`)
    writeFileSync(f, fakeApk(kind))
    return f
  }
  test('a META-INF certificate or the v2/v3 signing block counts; neither does not', () => {
    expect(isSignedApk(at('v1'))).toBe(true)
    expect(isSignedApk(at('v2'))).toBe(true)
    expect(isSignedApk(at('unsigned'))).toBe(false)
    writeFileSync(join(dir, 'junk.apk'), 'not a zip')
    expect(isSignedApk(join(dir, 'junk.apk'))).toBe(false)
  })
})

describe('toolchainApk', () => {
  test('an APK older than the run start is not the answer', () => {
    const task = join(dir, 'build/tasks/_androidApp_buildAndroidRelease')
    mkdirSync(task, { recursive: true })
    const apk = join(task, 'app-release.apk')
    writeFileSync(apk, 'x')
    utimesSync(apk, new Date(2020, 0, 1), new Date(2020, 0, 1))
    expect(toolchainApk(dir, config, Date.now() - 1000)).toBeUndefined()
    expect(toolchainApk(dir, config)).toBe('build/tasks/_androidApp_buildAndroidRelease/app-release.apk')
  })

  test('the newest .apk of the release task, repo-relative; undefined when none', () => {
    expect(toolchainApk(dir, config)).toBeUndefined()
    const task = join(dir, 'build/tasks/_androidApp_buildAndroidRelease')
    mkdirSync(task, { recursive: true })
    expect(toolchainApk(dir, config)).toBeUndefined()
    writeFileSync(join(task, 'app-release.apk'), 'x')
    expect(toolchainApk(dir, config)).toBe('build/tasks/_androidApp_buildAndroidRelease/app-release.apk')
  })
})
