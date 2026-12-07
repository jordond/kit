import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeApk } from '../helpers/apk'
import { type Fixture, fixture } from '../helpers/fixture'

/** Kotlin toolchain (Amper) app: Android built by `./kotlin package`, no Gradle. */

const b64 = (s: string) => Buffer.from(s).toString('base64')
const SECRETS = {
  PLAY_SERVICE_ACCOUNT_BASE64: b64('{"type": "service_account", "private_key": "pk-value"}'),
  ANDROID_KEYSTORE_BASE64: b64('keystore-bytes'),
  ANDROID_KEYSTORE_ALIAS: 'upload',
  ANDROID_KEYSTORE_PASSWORD: 'ks-password-value',
}

interface Logged {
  argv: string[]
  cwd?: string
  env?: Record<string, string>
  yaml?: string
  props?: string | null
  meta?: string | null
}

let f: Fixture
let remote: string
const MODULE = 'androidApp/module.yaml'

function sh(cmd: string[], cwd = f.dir) {
  const r = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`${cmd.join(' ')}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

const log = (name: string): Logged[] =>
  existsSync(join(f.dir, name))
    ? readFileSync(join(f.dir, name), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Logged)
    : []
const lanes = () => log('.lanes.log').filter((c) => c.argv[0] === 'exec')
const kotlin = () => log('.kotlin.log')

const run = (args: string[], env: Record<string, string> = {}) =>
  f.kit(args, { env: { ...SECRETS, GITHUB_ACTIONS: '', KIT_TEST_LOG: join(f.dir, '.kotlin.log'), ...env } })

beforeEach(() => {
  f = fixture('release-toolchain', ['bundle', 'java', 'ktlint'])
  const laneLog = join(f.dir, '.lanes.log')
  writeFileSync(laneLog, '')
  f.script(
    'bundle',
    `bun -e 'const e=process.env;console.log(JSON.stringify({argv:process.argv.slice(1),cwd:process.cwd(),env:Object.fromEntries(Object.entries(e).filter(([k])=>/^(KIT_|ANDROID_)/.test(k)))}))' -- "$@" >> "${laneLog}"
case "$*" in
  *"android next_code"*) echo "KIT_NEXT_CODE=42" ;;
esac
exit 0`,
  )
  sh(['git', 'init', '-q', '-b', 'main'])
  sh(['git', 'config', 'user.email', 't@example.com'])
  sh(['git', 'config', 'user.name', 'T'])
  writeFileSync(
    join(f.dir, '.gitignore'),
    '.fakebin/\n.calls.log\n.lanes.log\n.kotlin.log\n.kotlin-fail\nnode_modules/\nbuild/\n',
  )
  sh(['git', 'add', '-A'])
  sh(['git', 'commit', '-qm', 'feat: first'])
  remote = mkdtempSync(join(tmpdir(), 'kit-remote-'))
  sh(['git', 'init', '-q', '--bare', remote])
  sh(['git', 'remote', 'add', 'origin', remote])
  sh(['git', 'push', '-q', 'origin', 'main'])
})

afterEach(() => {
  f.cleanup()
  rmSync(remote, { recursive: true, force: true })
})

describe('kit release android (Kotlin toolchain)', () => {
  test('internal: next_code → kotlin package with release values → upload_play; module.yaml restored', async () => {
    const original = readFileSync(join(f.dir, MODULE), 'utf8')
    const r = await run(['release', 'android', '--track', 'internal', '--json'])
    expect(r.stderr).not.toContain('java')
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.stdout)
    expect(doc).toMatchObject({ version: '1.4.0', build: 42, uploaded: true, tag: 'android/v1.4.0+42' })
    expect(doc.artifacts.aab).toEndWith('build/tasks/_androidApp_bundleAndroid/gradle-project-release.aab')

    expect(lanes().map((c) => c.argv.slice(2).join(' '))).toEqual([
      'android next_code',
      'android upload_play',
    ])
    expect(lanes()[1]!.env!.KIT_ANDROID_AAB).toBe(doc.artifacts.aab)

    const [pkg] = kotlin()
    expect(pkg!.argv).toEqual(['package', '-m', 'androidApp'])
    expect(pkg!.yaml).toContain(
      '    versionName: "1.4.0"\n    versionCode: 42\n    signing:\n      enabled: true\n',
    )
    expect(pkg!.props).toMatch(
      /^storeFile=\/.*release\.keystore\nstorePassword=ks-password-value\nkeyAlias=upload\nkeyPassword=ks-password-value\n$/,
    )
    // restored, and nothing else in the tree changed
    expect(readFileSync(join(f.dir, MODULE), 'utf8')).toBe(original)
    expect(sh(['git', 'status', '--porcelain'])).toBe('')
    // passwords never reach the output
    expect(r.stderr).not.toContain('ks-password-value')
  })

  test('sentry: the bundle carries a ProGuard UUID and the mapping is uploaded under it', async () => {
    const config = join(f.dir, 'kit.config.ts')
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace(
        "      module: 'androidApp',\n",
        "      module: 'androidApp',\n      sentry: { org: 'o', project: 'p' },\n",
      ),
    )
    sh(['git', 'commit', '-qam', 'sentry'])
    sh(['git', 'push', '-q', 'origin', 'main'])

    // Required: without the token the release stops before it builds.
    const missing = await run(['release', 'android', '--track', 'internal', '--code', '5'], {
      SENTRY_AUTH_TOKEN: '',
    })
    expect(missing.code).toBe(3)
    expect(missing.stderr).toContain('Missing release secrets: SENTRY_AUTH_TOKEN')
    expect(kotlin()).toEqual([])
    expect(lanes()).toEqual([])

    const r = await run(['release', 'android', '--track', 'internal', '--json'], {
      SENTRY_AUTH_TOKEN: 'sentry-token-value',
    })
    expect(r.code).toBe(0)
    expect(r.stderr).not.toContain('sentry-token-value')
    const doc = JSON.parse(r.stdout)
    expect(lanes().map((c) => c.argv.slice(2).join(' '))).toEqual([
      'android next_code',
      'android upload_play',
      'android upload_mapping',
    ])
    const upload = lanes()[2]!.env!
    const uuid = upload.KIT_SENTRY_PROGUARD_UUID!
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(upload).toMatchObject({ KIT_SENTRY_ORG: 'o', KIT_SENTRY_PROJECT: 'p' })
    expect(upload.KIT_ANDROID_MAPPING).toBe(doc.artifacts.mapping)
    expect(doc.artifacts.mapping).toEndWith('outputs/mapping/release/mapping.txt')
    // the build saw the UUID, and the asset is gone again
    expect(kotlin()[0]!.meta).toBe(`io.sentry.ProguardUuids=${uuid}\n`)
    expect(existsSync(join(f.dir, 'androidApp/assets/sentry-debug-meta.properties'))).toBe(false)
    expect(sh(['git', 'status', '--porcelain'])).toBe('')
  })

  describe('sentry mapping lookup', () => {
    beforeEach(() => {
      const config = join(f.dir, 'kit.config.ts')
      writeFileSync(
        config,
        readFileSync(config, 'utf8').replace(
          "      module: 'androidApp',\n",
          "      module: 'androidApp',\n      sentry: { org: 'o', project: 'p' },\n",
        ),
      )
      sh(['git', 'commit', '-qam', 'sentry'])
      sh(['git', 'push', '-q', 'origin', 'main'])
    })

    test('R8 up to date: the mapping older than the build is uploaded under the new UUID', async () => {
      const r = await run(['release', 'android', '--track', 'internal', '--code', '5', '--json'], {
        SENTRY_AUTH_TOKEN: 't',
        KIT_TEST_R8: 'uptodate',
      })
      expect(r.stderr).not.toContain('wrote no R8 mapping')
      expect(r.code).toBe(0)
      const doc = JSON.parse(r.stdout)
      expect(doc.artifacts.mapping).toEndWith(
        'build/tasks/_androidApp_bundleAndroid/gradle-project/build/_androidApp/outputs/mapping/release/mapping.txt',
      )
      const upload = lanes().find((c) => c.argv.slice(2).join(' ') === 'android upload_mapping')!
      expect(upload.env!.KIT_ANDROID_MAPPING).toBe(doc.artifacts.mapping)
      expect(kotlin()[0]!.meta).toBe(`io.sentry.ProguardUuids=${upload.env!.KIT_SENTRY_PROGUARD_UUID}\n`)
    })

    test('no mapping at all: the build step fails and nothing is uploaded', async () => {
      const r = await run(['release', 'android', '--track', 'internal', '--code', '5'], {
        SENTRY_AUTH_TOKEN: 't',
        KIT_TEST_R8: 'off',
      })
      expect(r.code).not.toBe(0)
      expect(r.stderr).toContain('kotlin package -m androidApp wrote no R8 mapping')
      expect(lanes()).toEqual([])
      expect(existsSync(join(f.dir, 'androidApp/assets/sentry-debug-meta.properties'))).toBe(false)
      expect(sh(['git', 'status', '--porcelain'])).toBe('')
    })
  })

  test('without sentry, nothing is written into the bundle and no mapping is uploaded', async () => {
    const r = await run(['release', 'android', '--track', 'internal', '--code', '5'])
    expect(r.code).toBe(0)
    expect(kotlin()[0]!.meta).toBeNull()
    expect(lanes().map((c) => c.argv.slice(2).join(' '))).toEqual(['android upload_play'])
  })

  test('a failed build restores module.yaml and uploads nothing', async () => {
    writeFileSync(join(f.dir, '.kotlin-fail'), '')
    const r = await run(['release', 'android', '--track', 'internal', '--code', '5'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('compilation failed')
    expect(lanes()).toEqual([])
    expect(sh(['git', 'status', '--porcelain'])).toBe('')
    expect(sh(['git', 'tag'])).toBe('')
  })

  test('gates run through the wrapper', async () => {
    const r = await run(['release', 'android', '-t', 'beta', '--code', '7', '--yes', '--dry-run'])
    expect(r.code).toBe(0)
    expect(kotlin().map((c) => c.argv.join(' '))).toEqual(['test -m shared', 'package -m androidApp'])
  })

  test('module.yaml versionName drift → exit 4 before any lane', async () => {
    const path = join(f.dir, MODULE)
    writeFileSync(path, readFileSync(path, 'utf8').replace('"1.4.0"', '"1.3.0"'))
    sh(['git', 'commit', '-qam', 'drift'])
    const r = await run(['release', 'android', '--track', 'internal'])
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('Android version drift')
    expect(lanes()).toEqual([])
  })
})

test('kit version bump rewrites the TOML and versionName in one commit', async () => {
  const r = await run(['version', 'bump', 'minor', '--no-push', '--json'])
  expect(r.code).toBe(0)
  expect(JSON.parse(r.stdout)).toMatchObject({ module: MODULE, changes: [{ name: 'android', to: '1.5.0' }] })
  expect(readFileSync(join(f.dir, 'libs.versions.toml'), 'utf8')).toContain('app-android-version = "1.5.0"')
  expect(readFileSync(join(f.dir, MODULE), 'utf8')).toContain('    versionName: "1.5.0"\n')
  expect(sh(['git', 'show', '--name-only', '--format=%s', 'HEAD']).split('\n')).toEqual([
    'chore(release): android 1.5.0',
    '',
    MODULE,
    'libs.versions.toml',
  ])
})

test('kit test / build --release / kotlin passthrough run the wrapper', async () => {
  expect((await run(['test'])).code).toBe(0)
  expect((await run(['build', 'app', '--release'])).code).toBe(0)
  expect((await run(['kotlin', 'show', 'modules'])).code).toBe(0)
  expect(kotlin().map((c) => c.argv.join(' '))).toEqual(['test', 'package -m androidApp', 'show modules'])
})

test('kit doctor: toolchain pinned, versions agree, java not required', async () => {
  f.fail('java', 1, 'Unable to locate a Java Runtime')
  const r = await run(['doctor', '--json'])
  const checks = JSON.parse(r.stdout).checks as { id: string; status: string; detail?: string }[]
  const by = (id: string) => checks.find((c) => c.id === id)
  expect(by('toolchain')).toMatchObject({ status: 'ok', detail: '0.13.0' })
  expect(by('android-version')).toMatchObject({ status: 'ok' })
  expect(by('java')?.status).toBe('warn')
  expect(by('android-sdk')?.status).not.toBe('fail')
})

test('kit lint / lint --fix run ktlint; doctor requires it', async () => {
  expect((await run(['lint'])).code).toBe(0)
  expect((await run(['lint', '--fix'])).code).toBe(0)
  const calls = f.calls().filter((c) => c.bin === 'ktlint')
  expect(calls.map((c) => c.argv.slice(0, 2).join(' '))).toEqual(['--relative **/*.kt', '--relative -F'])
  f.fail('ktlint', 1, 'androidApp/src/Main.kt:1:1: Unused import (standard:no-unused-imports)')
  const bad = await run(['lint'])
  expect(bad.code).toBe(1)
  expect(bad.stderr).toContain('no-unused-imports')
  expect(bad.stderr).toContain('kit lint --fix')
})

test('kit installed in .kit: doctor reads the pin from .kit/package.json', async () => {
  const { mkdirSync } = await import('node:fs')
  mkdirSync(join(f.dir, '.github/workflows'), { recursive: true })
  writeFileSync(
    join(f.dir, '.github/workflows/ci.yml'),
    'jobs:\n  a:\n    steps:\n      - uses: jordond/kit/.github/actions/setup@abc123 # v1.2.3\n',
  )
  const r = await run(['doctor', '--json'])
  const checks = JSON.parse(r.stdout).checks as { id: string; status: string; detail?: string }[]
  expect(checks.find((c) => c.id === 'ci-pin')).toMatchObject({ status: 'ok', detail: '1.2.3' })
})

describe('kit build --apk (Kotlin toolchain)', () => {
  const original = () => readFileSync(join(f.dir, MODULE), 'utf8')
  let before0 = ''
  beforeEach(() => {
    before0 = original()
  })
  const noSecrets = (out: string) => {
    expect(out).not.toContain(SECRETS.ANDROID_KEYSTORE_PASSWORD)
    expect(out).not.toContain(SECRETS.ANDROID_KEYSTORE_BASE64)
  }

  test('signs from ANDROID_KEYSTORE_* for the build, then restores module.yaml', async () => {
    const before = original()
    const r = await run(['build', 'app', '--apk'])
    expect(r.code).toBe(0)
    expect(kotlin().map((c) => c.argv.join(' '))).toEqual(['build -m androidApp -p android -v release'])
    const logged = kotlin()[0]!
    expect(logged.yaml).toContain('enabled: true')
    expect(logged.props).toMatch(/^storeFile=\/.*release\.keystore\n/)
    expect(logged.props).toContain('keyAlias=upload\n')
    expect(original()).toBe(before)
    expect(r.stderr).toContain(
      'release artifact: build/tasks/_androidApp_buildAndroidRelease/app-release.apk',
    )
    noSecrets(r.stdout + r.stderr)
  })

  test('a failed build restores module.yaml', async () => {
    const before = original()
    writeFileSync(join(f.dir, '.kotlin-fail'), '')
    const r = await run(['build', 'app', '--apk'])
    expect(r.code).toBe(1)
    expect(original()).toBe(before)
    noSecrets(r.stdout + r.stderr)
  })

  test('--json carries the artifact and no secret', async () => {
    const r = await run(['build', 'app', '--apk', '--json'])
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.stdout)
    expect(doc.artifact).toEndWith('_androidApp_buildAndroidRelease/app-release.apk')
    expect(doc.artifact.startsWith('/')).toBe(false)
    noSecrets(r.stdout + r.stderr)
    const storeFile = /^storeFile=(.*)$/m.exec(kotlin()[0]!.props ?? '')?.[1]
    expect(storeFile).toBeTruthy()
    expect(r.stdout + r.stderr).not.toContain(storeFile!)
  })

  test('without ANDROID_KEYSTORE_* it exits with the config code, builds nothing, leaves module.yaml', async () => {
    const before = original()
    const r = await run(['build', 'app', '--apk'], {
      ANDROID_KEYSTORE_BASE64: '',
      ANDROID_KEYSTORE_ALIAS: '',
      ANDROID_KEYSTORE_PASSWORD: '',
    })
    expect(r.code).toBe(3)
    expect(r.stderr).toContain('Missing release secrets: ANDROID_KEYSTORE_BASE64, ANDROID_KEYSTORE_PASSWORD')
    expect(kotlin()).toEqual([])
    expect(original()).toBe(before)
  })

  test('--json says which key signed', async () => {
    const doc = JSON.parse((await run(['build', 'app', '--apk', '--json'])).stdout)
    expect(doc.signing).toBe('secrets')
  })

  test('an APK written by an earlier run only is not the artifact', async () => {
    const dir = join(f.dir, 'build/tasks/_androidApp_buildAndroidRelease')
    mkdirSync(dir, { recursive: true })
    const apk = join(dir, 'app-release.apk')
    writeFileSync(apk, fakeApk('v1'))
    utimesSync(apk, new Date(2020, 0, 1), new Date(2020, 0, 1))
    const r = await run(['build', 'app', '--apk'], { KIT_TEST_APK: 'none' })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('no APK was written')
    expect(original()).toBe(before0)
  })

  test('v2/v3-only signing (no META-INF entry) is signed', async () => {
    expect((await run(['build', 'app', '--apk'], { KIT_TEST_APK: 'v2' })).code).toBe(0)
  })

  test.each(['unsigned', 'unsigned-name'])('an unsigned APK (%s) fails with exit 4', async (mode) => {
    const r = await run(['build', 'app', '--apk'], { KIT_TEST_APK: mode })
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('The release APK is unsigned')
    expect(original()).toBe(before0)
    noSecrets(r.stdout + r.stderr)
  })

  test("no secrets but signing in module.yaml: builds with the module's own signing", async () => {
    const withSigning = before0.replace(
      /(\n {4}versionName: "1.4.0")/,
      '$1\n    signing:\n      enabled: true\n      propertiesFile: ./keystore.properties',
    )
    expect(withSigning).not.toBe(before0)
    writeFileSync(join(f.dir, MODULE), withSigning)
    const none = { ANDROID_KEYSTORE_BASE64: '', ANDROID_KEYSTORE_ALIAS: '', ANDROID_KEYSTORE_PASSWORD: '' }
    const r = await run(['build', 'app', '--apk'], none)
    expect(r.code).toBe(0)
    expect(r.stderr).toContain("the module's own settings.android.signing")
    expect(kotlin()[0]!.yaml).toBe(withSigning)
    expect(original()).toBe(withSigning)
    const j = JSON.parse((await run(['build', 'app', '--apk', '--json'], none)).stdout)
    expect(j.signing).toBe('module')
  })

  test('a module.yaml left patched by an earlier run is refused', async () => {
    const left = before0.replace(
      /(\n {4}versionName: "1.4.0")/,
      '$1\n    signing:\n      enabled: true\n      propertiesFile: "/tmp/kit-secrets-x/keystore.properties"',
    )
    writeFileSync(join(f.dir, MODULE), left)
    const r = await run(['build', 'app', '--apk'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('git checkout -- androidApp/module.yaml')
    expect(kotlin()).toEqual([])
    expect(original()).toBe(left)
  })

  test('--dry-run --json emits the plan and writes nothing', async () => {
    const r = await run(['build', 'app', '--apk', '--dry-run', '--json'])
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.stdout)
    expect(doc.plan[0].commands[0].cmd).toEqual([
      './kotlin',
      'build',
      '-m',
      'androidApp',
      '-p',
      'android',
      '-v',
      'release',
    ])
    expect(doc.artifact).toBeUndefined()
    expect(kotlin()).toEqual([])
    expect(original()).toBe(before0)
    noSecrets(r.stdout + r.stderr)
  })

  describe.each([
    ['build: false', 'build: false'],
    ['build.release', "build: { release: 'echo custom-release' }"],
  ])('%s is not the kind default', (_name, line) => {
    test('no secrets are read, module.yaml is not touched, no artifact fields', async () => {
      const cfg = join(f.dir, 'kit.config.ts')
      writeFileSync(
        cfg,
        readFileSync(cfg, 'utf8').replace("kind: 'kotlin', dir: '.'", `kind: 'kotlin', dir: '.', ${line}`),
      )
      const r = await run(['build', 'app', '--apk', '--json'], {
        ANDROID_KEYSTORE_BASE64: '',
        ANDROID_KEYSTORE_ALIAS: '',
        ANDROID_KEYSTORE_PASSWORD: '',
      })
      expect(r.code).toBe(0)
      const doc = JSON.parse(r.stdout)
      expect(doc.artifact).toBeUndefined()
      expect(doc.signing).toBeUndefined()
      expect(kotlin()).toEqual([])
      expect(original()).toBe(before0)
    })
  })

  test('--dry-run plans the command and writes nothing', async () => {
    const before = original()
    const r = await run(['build', 'app', '--apk', '--dry-run'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('./kotlin build -m androidApp -p android -v release')
    expect(r.stderr).toContain('signs with ANDROID_KEYSTORE_*')
    expect(kotlin()).toEqual([])
    expect(original()).toBe(before)
    noSecrets(r.stdout + r.stderr)
  })
})
