import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

/** `release.buildValues`: checked before a release build on both build tools, and never printed. */

const b64 = (s: string) => Buffer.from(s).toString('base64')
const SECRETS = {
  ASC_KEY_ID: 'KEYID123',
  ASC_ISSUER_ID: 'issuer-uuid',
  ASC_KEY_P8_BASE64: b64('-----BEGIN PRIVATE KEY-----\nbody\n-----END PRIVATE KEY-----\n'),
  MATCH_PASSWORD: 'match-pass-value',
  MATCH_GIT_URL: 'https://github.com/example/certs.git',
  PLAY_SERVICE_ACCOUNT_BASE64: b64('{"type": "service_account"}'),
  ANDROID_KEYSTORE_BASE64: b64('keystore-bytes'),
  ANDROID_KEYSTORE_ALIAS: 'upload',
  ANDROID_KEYSTORE_PASSWORD: 'ks-password-value',
  SENTRY_AUTH_TOKEN: 'sentry-token-value',
}
const GOOD = { ANDROID_STORE_KEY: 'goog_sentinel1', IOS_STORE_KEY: 'appl_sentinel2', API_URL: '' }
const BAD = {
  ANDROID_STORE_KEY: 'test_sentinel3',
  IOS_STORE_KEY: 'test_sentinel4',
  API_URL: 'http://sentinel5',
}
const VALUES = `buildValues: {
      ANDROID_STORE_KEY: { platforms: ['android'], match: '^goog_.+', hint: 'docs/store-key.md' },
      IOS_STORE_KEY: { platforms: ['ios'], match: '^appl_.+', hint: 'docs/store-key.md' },
      API_URL: { optional: true, match: '^https://' },
    },`
const IOS = `ios: {
      bundleIds: ['app.example'],
      project: 'ios/module.xcodeproj',
      scheme: 'app',
      output: 'App.ipa',
    },`

const KINDS = {
  gradle: {
    fixture: 'release',
    wrapper: 'client/gradlew',
    config: (s: string) =>
      s
        .replace(
          "gradle: { root: 'client' },",
          "gradle: { root: 'client' },\n  targets: { app: { kind: 'gradle', dir: 'client' } },",
        )
        .replace('release: {', `release: {\n    ${VALUES}`),
  },
  kotlin: {
    fixture: 'release-toolchain',
    wrapper: 'kotlin',
    config: (s: string) =>
      s
        .replace(
          "keys: { android: 'app-android-version' }",
          "keys: { android: 'app-android-version', ios: 'app-android-version' }",
        )
        .replace('release: {', `release: {\n    ${VALUES}\n    ${IOS}`),
  },
}

let f: Fixture
let remote: string

describe.each(['gradle', 'kotlin'] as const)('build values on a %s target', (name) => {
  const kind = KINDS[name]
  const log = (file: string) => (existsSync(join(f.dir, file)) ? readFileSync(join(f.dir, file), 'utf8') : '')
  /** Nothing ran: no build tool, no lane. */
  const untouched = () => {
    expect(log('.build.log')).toBe('')
    expect(log('.lanes.log')).toBe('')
  }
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(['git', ...args], { cwd: f.dir, stdout: 'pipe', stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
  }
  const run = async (args: string[], env: Record<string, string> = {}) => {
    const r = await f.kit(args, {
      env: { ...SECRETS, ...GOOD, KIT_TEST_LOG: join(f.dir, '.build.log'), ...env },
    })
    // The one rule every command shares.
    expect(r.stdout + r.stderr).not.toContain('sentinel')
    return r
  }

  beforeEach(() => {
    f = fixture(kind.fixture, ['bundle', 'ktlint'])
    const config = join(f.dir, 'kit.config.ts')
    const text = kind.config(readFileSync(config, 'utf8'))
    expect(text).toContain('IOS_STORE_KEY')
    writeFileSync(config, text)
    // A build that echoes what it was given: kit must mask it.
    const wrapper = join(f.dir, kind.wrapper)
    const echo = 'echo "values $ANDROID_STORE_KEY $IOS_STORE_KEY"'
    writeFileSync(wrapper, readFileSync(wrapper, 'utf8').replace('#!/bin/sh\n', `#!/bin/sh\n${echo}\n`))
    f.script(
      'bundle',
      `case "$1" in exec) echo "$*" >> "${join(f.dir, '.lanes.log')}" ;; esac
${echo}
case "$*" in
  *"android next_code"*) echo "KIT_NEXT_CODE=42" ;;
  *"ios next_build"*) echo "KIT_NEXT_BUILD=7" ;;
  *"android build"*) echo "KIT_ARTIFACT_AAB=/tmp/app.aab" ;;
  *"ios build"*) echo "KIT_ARTIFACT_IPA=/tmp/App.ipa"; echo "KIT_ARTIFACT_DSYM=/tmp/App.dSYM.zip" ;;
esac
exit 0`,
    )
    writeFileSync(
      join(f.dir, '.gitignore'),
      '.fakebin/\n.calls.log\n.lanes.log\n.build.log\n.kotlin-fail\nnode_modules/\nbuild/\n',
    )
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 't@example.com')
    git('config', 'user.name', 'T')
    git('add', '-A')
    git('commit', '-qm', 'feat: first')
    remote = mkdtempSync(join(tmpdir(), 'kit-remote-'))
    git('init', '-q', '--bare', remote)
    git('remote', 'add', 'origin', remote)
  })
  afterEach(() => {
    f.cleanup()
    rmSync(remote, { recursive: true, force: true })
  })

  const ANDROID_COMMANDS = [
    ['build', 'app', '--apk'],
    ['build', 'app', '--release'],
    ['release', 'android', '-t', 'internal', '--code', '5', '--dry-run'],
  ]

  describe.each(ANDROID_COMMANDS.map((c) => [c.join(' '), c] as const))('kit %s', (_title, command) => {
    test('missing or blank: exit 3, nothing built, Android keys only', async () => {
      for (const value of ['', '   ']) {
        const r = await run([...command], { ANDROID_STORE_KEY: value, IOS_STORE_KEY: '' })
        expect(r.code).toBe(3)
        expect(r.stderr).toContain('Missing or invalid build values for android:')
        expect(r.stderr).toContain('ANDROID_STORE_KEY is missing (docs/store-key.md)')
        expect(r.stderr).not.toContain('IOS_STORE_KEY')
        untouched()
      }
    })

    test('wrong prefix and an invalid optional value: exit 4, both listed', async () => {
      const r = await run([...command, '--verbose'], BAD)
      expect(r.code).toBe(4)
      expect(r.stderr).toContain('ANDROID_STORE_KEY does not match ^goog_.+ (docs/store-key.md)')
      expect(r.stderr).toContain('API_URL does not match ^https://')
      untouched()
    })

    test('--json: one document with the problems and the exit code', async () => {
      const r = await run([...command, '--json'], BAD)
      expect(r.code).toBe(4)
      const doc = JSON.parse(r.stdout)
      expect(doc).toMatchObject({ ok: false, exitCode: 4 })
      expect(doc.error).toContain('ANDROID_STORE_KEY does not match')
      untouched()
    })

    test('good values build, the optional one unset; the build output is masked', async () => {
      const r = await run([...command, '--verbose'])
      expect(r.code).toBe(0)
      expect(log('.build.log') + log('.lanes.log')).not.toBe('')
      expect(r.stderr).toContain('values *** ***')
    })
  })

  test.each(['--apk', '--release'])(
    'kit build %s --dry-run warns and still prints the plan',
    async (flag) => {
      const r = await run(['build', 'app', flag, '--dry-run'], BAD)
      expect(r.code).toBe(0)
      expect(r.stderr).toContain('ANDROID_STORE_KEY does not match')
      expect(r.stderr).toContain(name === 'gradle' ? ':android:' : 'androidApp')
      const json = await run(['build', 'app', flag, '--dry-run', '--json'], BAD)
      expect(JSON.parse(json.stdout).plan).toHaveLength(1)
      untouched()
    },
  )

  test('a failed build keeps the values out of --json', async () => {
    const wrapper = join(f.dir, kind.wrapper)
    writeFileSync(wrapper, '#!/bin/sh\necho "values $ANDROID_STORE_KEY"\nexit 1\n')
    const r = await run(['build', 'app', '--release', '--json'])
    expect(r.code).toBe(1)
    expect(JSON.parse(r.stdout).steps[0].output).toContain('values ***')
  })

  test('debug builds, kit test and kit check do not ask', async () => {
    // Their output is not a release build's, so the fake must not echo what it was given.
    const wrapper = join(f.dir, kind.wrapper)
    writeFileSync(wrapper, readFileSync(wrapper, 'utf8').replace(/^echo "values.*\n/m, ''))
    for (const command of [
      ['build', 'app'],
      ['test', 'app'],
      ['check', 'app'],
    ]) {
      const r = await run(command, BAD)
      expect(r.code).toBe(0)
      expect(r.stderr).not.toContain('build values')
    }
  })

  test('build: false has nothing to check', async () => {
    const config = join(f.dir, 'kit.config.ts')
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace(/(kind: '(?:gradle|kotlin)', dir: '[^']*')/, '$1, build: false'),
    )
    const r = await run(['build', 'app', '--release'], BAD)
    expect(r.code).toBe(0)
    expect(r.stderr).not.toContain('build values')
  })

  test('kit release --skip build-values goes on, with the values still masked', async () => {
    const r = await run(
      ['release', 'android', '-t', 'internal', '--dry-run', '--verbose', '--skip', 'build-values'],
      BAD,
    )
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('skipped preflight: build values (--skip build-values)')
    expect(log('.lanes.log')).toContain('android next_code')
  })

  test.if(name === 'gradle')('a value that is part of an artifact path leaves the path whole', async () => {
    const r = await run(
      ['release', 'android', '-t', 'internal', '--dry-run', '--json', '--skip', 'build-values'],
      {
        ANDROID_STORE_KEY: 'app.aab',
      },
    )
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).artifacts.aab).toBe('/tmp/app.aab')
  })

  test('buildConstants: a release wants the committed manifest, and --skip reaches the build', async () => {
    const config = join(f.dir, 'kit.config.ts')
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace(
        'buildValues: {',
        "buildConstants: { package: 'a.b' },\n    buildValues: {",
      ),
    )
    const build = ['build', 'app', '--apk']
    const missing = await run(build)
    expect(missing.code).toBe(4)
    expect(missing.stderr).toContain('.kit/build-values.properties is missing')
    untouched()
    expect((await run(['release', 'build-values', '--check'])).code).toBe(4)
    expect((await run(['release', 'build-values', '--dry-run'])).code).toBe(0)
    expect((await run(build)).code).toBe(4)
    const written = await run(['release', 'build-values', '--json'])
    expect(JSON.parse(written.stdout)).toMatchObject({ state: 'missing', written: true })
    expect((await run(['release', 'build-values', '--check'])).code).toBe(0)
    expect((await run(build)).code).toBe(0)

    git('add', '-A')
    git('commit', '-qm', 'chore: manifest')
    const bundle = join(f.dir, '.fakebin/bundle')
    writeFileSync(
      bundle,
      `${readFileSync(bundle, 'utf8').replace('exit 0', 'echo "skip=$KIT_SKIP_BUILD_VALUES"\nexit 0')}`,
    )
    const skipped = await run(
      ['release', 'android', '-t', 'internal', '--dry-run', '--verbose', '--skip', 'build-values'],
      BAD,
    )
    expect(skipped.code).toBe(0)
    expect(skipped.stderr).toContain('skip=1')
  })

  test('kit doctor warns and does not fail over it', async () => {
    const check = async (env: Record<string, string>) => {
      const r = await run(['doctor', '--json'], env)
      return JSON.parse(r.stdout).checks.find((c: { id: string }) => c.id === 'build-values')
    }
    expect((await check({})).status).toBe('ok')
    const bad = await check({ ...BAD, IOS_STORE_KEY: '' })
    expect(bad.status).toBe('warn')
    expect(bad.detail).toContain('ANDROID_STORE_KEY does not match ^goog_.+')
    expect(bad.detail).toContain('IOS_STORE_KEY is missing')
  })

  describe.if(process.platform === 'darwin')('with iOS', () => {
    beforeEach(() => f.script('xcodebuild', 'exit 0'))

    test('kit release ios checks the iOS values only', async () => {
      const r = await run(['release', 'ios', '-t', 'internal', '--dry-run'], { ...BAD, API_URL: '' })
      expect(r.code).toBe(4)
      expect(r.stderr).toContain('build values for ios:')
      expect(r.stderr).toContain('IOS_STORE_KEY does not match ^appl_.+')
      expect(r.stderr).not.toContain('ANDROID_STORE_KEY')
      untouched()
    })

    test('kit release mobile reports both platforms at once; one missing value is exit 3', async () => {
      const r = await run(['release', 'mobile', '-t', 'internal', '--json'], {
        ...BAD,
        ANDROID_STORE_KEY: '',
      })
      expect(r.code).toBe(3)
      const { error } = JSON.parse(r.stdout)
      expect(error).toContain('for android and ios:')
      expect(error).toContain('ANDROID_STORE_KEY is missing')
      expect(error).toContain('IOS_STORE_KEY does not match')
      expect(error).toContain('API_URL does not match')
      untouched()
    })
  })
})
