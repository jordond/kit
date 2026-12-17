import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseConfig } from '../../src/config/load'
import type { KitConfig } from '../../src/config/schema'
import { checkBuildConstants } from '../../src/lib/doctor/checks'
import {
  buildManifest,
  MANIFEST,
  manifestState,
  SKIP_ENV,
  toolchainPluginProblems,
  writeManifest,
} from '../../src/lib/release/build-constants'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (files: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'kit-constants-'))
  dirs.push(dir)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return dir
}

const release = {
  buildValues: {
    ANDROID_STORE_KEY: { platforms: ['android'], match: '^goog_\\w+$', hint: ' a\\b', constant: 'STORE_KEY' },
    IOS_STORE_KEY: { platforms: ['ios'], constant: 'STORE_KEY' },
    API_URL: { optional: true },
  },
  buildConstants: { package: 'com.example.app' },
}
const config = { release } as unknown as KitConfig

describe('the manifest', () => {
  test('names and rules, escaped for java.util.Properties', () => {
    expect(
      buildManifest(config)!
        .split('\n')
        .filter((l) => !l.startsWith('#')),
    ).toEqual([
      'package=com.example.app',
      'public=false',
      'values=ANDROID_STORE_KEY,IOS_STORE_KEY,API_URL',
      'ANDROID_STORE_KEY.constant=STORE_KEY',
      'ANDROID_STORE_KEY.platforms=android',
      'ANDROID_STORE_KEY.match=^goog_\\\\w+$',
      'ANDROID_STORE_KEY.hint=\\ a\\\\b',
      'IOS_STORE_KEY.constant=STORE_KEY',
      'IOS_STORE_KEY.platforms=ios',
      'API_URL.optional=true',
      '',
    ])
  })

  test('state follows the file and the config', () => {
    const root = tmp()
    const off = { release: { buildValues: release.buildValues } } as unknown as KitConfig
    expect(manifestState(root, off)).toBe('none')
    expect(manifestState(root, config)).toBe('missing')
    writeManifest(root, config)
    expect(manifestState(root, config)).toBe('current')
    expect(manifestState(root, off)).toBe('leftover')
    writeFileSync(join(root, MANIFEST), readFileSync(join(root, MANIFEST), 'utf8').replace('goog_', 'x_'))
    expect(manifestState(root, config)).toBe('stale')
  })

  test('the Kotlin side reads the same file and the same variable', () => {
    const kotlin = readFileSync(
      join(import.meta.dir, '../../toolchain/build-values/src/BuildValues.kt'),
      'utf8',
    )
    expect(kotlin).toContain(`MANIFEST = "${MANIFEST}"`)
    expect(kotlin).toContain(`SKIP_ENV = "${SKIP_ENV}"`)
  })
})

describe('the config', () => {
  const issues = (r: unknown) => {
    const { result } = parseConfig({ name: 'x', targets: {}, release: r })
    return result.success ? [] : result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
  }

  test('one constant name per object; a platform has its own object', () => {
    expect(issues(release)).toEqual([])
    const clash = { ...release.buildValues, IOS_STORE_KEY: { platforms: ['android'], constant: 'STORE_KEY' } }
    expect(issues({ ...release, buildValues: clash })).toEqual([
      "release.buildValues.IOS_STORE_KEY: The constant STORE_KEY is already ANDROID_STORE_KEY's: set another `constant`",
    ])
  })

  test('needs values, a package and Kotlin names', () => {
    expect(issues({ buildConstants: { package: 'a' } })[0]).toContain('Nothing to generate')
    expect(issues({ ...release, buildConstants: { package: 'a-b' } })[0]).toContain(
      'Expected a Kotlin package',
    )
    expect(issues({ ...release, buildValues: { 'A-B': {} } })[0]).toContain(
      'Not an environment variable name',
    )
    expect(issues({ ...release, buildValues: { A: { constant: '1' } } })[0]).toContain(
      'Expected a Kotlin identifier',
    )
  })
})

describe('the toolchain wiring', () => {
  const PLUGIN = '.kit/node_modules/@jordond/kit/toolchain/build-values'
  const project = `modules:\n  - core\n  - ${PLUGIN}\nplugins:\n  - ./${PLUGIN}\n`
  const module = (platforms: string) =>
    `product:\n  type: kmp/lib\n  platforms: [${platforms}]\nplugins:\n  build-values: enabled\n`
  const toolchain = { ...config, toolchain: { root: '.' } } as unknown as KitConfig
  const problems = (files: Record<string, string>) =>
    toolchainPluginProblems(tmp({ '.kit/package.json': '{}', ...files }), toolchain)

  test('complete', () => {
    expect(
      problems({
        'project.yaml': project,
        'core/module.yaml': module('android, iosArm64, iosSimulatorArm64'),
      }),
    ).toEqual([])
  })

  test('names each missing piece', () => {
    expect(
      problems({ 'project.yaml': 'modules:\n  - core\n', 'core/module.yaml': 'product: jvm/lib\n' }),
    ).toEqual([
      `project.yaml: add ${PLUGIN} to \`modules\``,
      `project.yaml: add ./${PLUGIN} to \`plugins\``,
      'no module.yaml has `plugins: { build-values: enabled }`',
    ])
  })

  test.each(['android, jvm', 'iosArm64'])('a module for %s only would crash the toolchain', (platforms) => {
    expect(problems({ 'project.yaml': project, 'core/module.yaml': module(platforms) })).toEqual([
      'core/module.yaml: the build-values plugin needs a module with android and iOS platforms',
    ])
  })

  test('not asked for without a toolchain', () => {
    expect(toolchainPluginProblems(tmp({ 'project.yaml': 'modules: []\n' }), config)).toEqual([])
  })
})

test('doctor: a stale manifest can be fixed, wiring cannot', () => {
  const fix = { description: 'x', action: { edit: () => undefined } }
  expect(checkBuildConstants('none', [], fix)).toBeUndefined()
  expect(checkBuildConstants('stale', ['w'], fix)).toMatchObject({ status: 'warn', fix })
  expect(checkBuildConstants('leftover', [], fix)?.fix).toBeUndefined()
  expect(checkBuildConstants('current', ['w'], fix)).toMatchObject({ status: 'warn', detail: 'w' })
  expect(checkBuildConstants('current', [], fix)?.status).toBe('ok')
})
