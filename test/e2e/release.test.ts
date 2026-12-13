import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

const b64 = (s: string) => Buffer.from(s).toString('base64')
const SECRETS = {
  ASC_KEY_ID: 'KEYID123',
  ASC_ISSUER_ID: 'issuer-uuid',
  ASC_KEY_P8_BASE64: b64('-----BEGIN PRIVATE KEY-----\nMIGTAgEAsecretbody\n-----END PRIVATE KEY-----\n'),
  MATCH_PASSWORD: 'match-pass-value',
  MATCH_GIT_URL: 'https://github.com/example/certs.git',
  MATCH_GIT_BASIC_AUTHORIZATION: 'basic-auth-value',
  PLAY_SERVICE_ACCOUNT_BASE64: b64('{"type": "service_account", "private_key": "pk-value"}'),
  ANDROID_KEYSTORE_BASE64: b64('keystore-bytes'),
  ANDROID_KEYSTORE_ALIAS: 'upload',
  ANDROID_KEYSTORE_PASSWORD: 'ks-password-value',
  SENTRY_AUTH_TOKEN: 'sentry-token-value',
}

interface LaneCall {
  argv: string[]
  cwd: string
  env: Record<string, string>
}

let f: Fixture
let remote: string
let laneLog: string

function sh(cmd: string[], cwd = f.dir) {
  const r = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`${cmd.join(' ')}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function lanes(): LaneCall[] {
  return readFileSync(laneLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as LaneCall)
    .filter((c) => c.argv[0] === 'exec')
}

const run = (args: string[], env: Record<string, string> = {}) =>
  f.kit(args, {
    env: { ...SECRETS, GITHUB_ACTIONS: '', KIT_TEST_LOG: join(f.dir, '.gradle.log'), ...env },
  })

// release.<platform>.metadata with one text file each, committed.
function withListings() {
  const config = join(f.dir, 'kit.config.ts')
  writeFileSync(
    config,
    readFileSync(config, 'utf8')
      .replace("output: 'App.ipa',", "output: 'App.ipa',\n      metadata: 'client/fastlane/metadata',")
      .replace(
        "module: ':android',",
        "module: ':android',\n      metadata: 'client/fastlane/metadata/android',",
      ),
  )
  for (const file of ['en-US/description.txt', 'android/en-US/title.txt']) {
    mkdirSync(join(f.dir, 'client/fastlane/metadata', file, '..'), { recursive: true })
    writeFileSync(join(f.dir, 'client/fastlane/metadata', file), 'Text\n')
  }
  sh(['git', 'add', '-A'])
  sh(['git', 'commit', '-qm', 'chore: listings'])
  sh(['git', 'push', '-q', 'origin', 'main'])
}

beforeEach(() => {
  f = fixture('release', ['bundle'])
  laneLog = join(f.dir, '.lanes.log')
  writeFileSync(laneLog, '')
  // Fake bundle: records argv/cwd/env, answers the lanes the way the shared Fastfile does.
  f.script(
    'bundle',
    `bun -e 'const e=process.env;console.log(JSON.stringify({argv:process.argv.slice(1),cwd:process.cwd(),env:Object.fromEntries(Object.entries(e).filter(([k])=>/^(KIT_|BUNDLE_|FASTLANE_|FL_|ASC_|MATCH_|ANDROID_)/.test(k)))}))' -- "$@" >> "${laneLog}"
case "$*" in
  *"android next_code"*) echo "[10:00:00]: KIT_NEXT_CODE=42" ;;
  *"ios next_build"*) echo "KIT_NEXT_BUILD=7" ;;
  *"android build"*) echo "KIT_ARTIFACT_AAB=/tmp/app.aab" ;;
  *"ios build"*) echo "printing secret $MATCH_PASSWORD"; echo "KIT_ARTIFACT_IPA=/tmp/App.ipa"; echo "KIT_ARTIFACT_DSYM=/tmp/App.dSYM.zip" ;;
esac
exit 0`,
  )
  sh(['git', 'init', '-q', '-b', 'main'])
  sh(['git', 'config', 'user.email', 't@example.com'])
  sh(['git', 'config', 'user.name', 'T'])
  writeFileSync(join(f.dir, '.gitignore'), '.fakebin/\n.calls.log\n.lanes.log\n.gradle.log\nnode_modules/\n')
  sh(['git', 'add', '-A'])
  sh(['git', 'commit', '-qm', 'feat: first'])
  sh(['git', 'commit', '-qm', 'fix: second', '--allow-empty'])
  remote = mkdtempSync(join(tmpdir(), 'kit-remote-'))
  sh(['git', 'init', '-q', '--bare', remote])
  sh(['git', 'remote', 'add', 'origin', remote])
  sh(['git', 'push', '-q', 'origin', 'main'])
})

afterEach(() => {
  f.cleanup()
  rmSync(remote, { recursive: true, force: true })
})

describe('kit release android', () => {
  test('internal: next_code → build → upload_play, then tags and pushes', async () => {
    const r = await run(['release', 'android', '--track', 'internal', '--json'])
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.stdout)
    expect(doc).toMatchObject({
      platform: 'android',
      track: 'internal',
      version: '1.4.0',
      build: 42,
      uploaded: true,
      tag: 'android/v1.4.0+42',
      tagPushed: true,
      artifacts: { aab: '/tmp/app.aab' },
    })
    expect(doc.notes).toBe('- fix: second\n- feat: first')
    // Timings: a total, and ms on every step.
    expect(Number.isInteger(doc.ms)).toBe(true)
    expect(doc.steps.length).toBeGreaterThan(0)
    for (const step of doc.steps)
      expect(step).toEqual({ title: expect.any(String), ok: true, ms: expect.any(Number) })
    const calls = lanes()
    expect(calls.map((c) => c.argv.slice(2).join(' '))).toEqual([
      'android next_code',
      'android build',
      'android upload_play',
    ])
    for (const c of calls) {
      expect(c.cwd.replace(/^\/private/, '')).toBe(join(f.dir, 'client').replace(/^\/private/, ''))
      expect(c.env.BUNDLE_GEMFILE).toEndWith('/fastlane/Gemfile')
      expect(c.env.KIT_FASTFILE).toEndWith('/fastlane/Fastfile')
      expect(c.env.BUNDLE_FROZEN).toBe('true')
      expect(c.env.FASTLANE_SKIP_DOCS).toBe('1')
      expect(c.env.KIT_ANDROID_PACKAGE).toBe('app.example')
    }
    const build = calls[1]!.env
    expect(build.KIT_ANDROID_VERSION).toBe('1.4.0')
    expect(build.KIT_ANDROID_CODE).toBe('42')
    expect(build.KIT_ANDROID_KEYSTORE_FILE).toMatch(/release\.keystore$/)
    expect(build.ANDROID_KEYSTORE_PASSWORD).toBe('ks-password-value') // inherited, never argv
    const upload = calls[2]!.env
    expect(upload).toMatchObject({ KIT_PLAY_TRACK: 'internal', KIT_ANDROID_AAB: '/tmp/app.aab' })
    expect(upload.KIT_PLAY_ROLLOUT).toBeUndefined()
    expect(sh(['git', 'ls-remote', '--tags', 'origin'])).toContain('refs/tags/android/v1.4.0+42')
    // secret files are gone after the run
    expect(await Bun.file(build.KIT_ANDROID_KEYSTORE_FILE!).exists()).toBe(false)
    // nothing in the tree changed
    expect(sh(['git', 'status', '--porcelain'])).toBe('')
  })

  test('prod on GitHub Actions: rollout from flag, gate runs, no prompt', async () => {
    const r = await run(
      ['release', 'android', '-t', 'prod', '--rollout', '0.25', '--code', '100', '--json'],
      {
        GITHUB_ACTIONS: 'true',
        // Stray values in the shell or the root .env must not decide either flag.
        KIT_INTERNAL: '1',
        KIT_PLAY_DRAFT: '1',
      },
    )
    expect(r.code).toBe(0)
    const calls = lanes()
    expect(calls.map((c) => c.argv.slice(2).join(' '))).toEqual(['android build', 'android upload_play'])
    expect(calls[1]!.env).toMatchObject({
      KIT_PLAY_TRACK: 'prod',
      KIT_PLAY_ROLLOUT: '0.25',
      KIT_ANDROID_CODE: '100',
      KIT_PLAY_DRAFT: '0',
    })
    expect(calls[0]!.env.KIT_INTERNAL).toBe('0')
    expect(readFileSync(join(f.dir, '.gradle.log'), 'utf8')).toContain(
      'gradlew :android:verifyBaselineProfile',
    )
  })

  test('prod with CI=true but not on GitHub Actions still needs a typed "prod", --yes or not', async () => {
    const r = await run(['release', 'android', '-t', 'prod', '--code', '100', '--yes'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('Production releases need a terminal')
    expect(lanes()).toEqual([])
  })

  test('--yes-prod answers the typed "prod" off a terminal', async () => {
    const r = await run(['release', 'android', '-t', 'prod', '--code', '100', '--yes-prod'])
    expect(r.stderr).not.toContain('Production releases need a terminal')
    expect(lanes().length).toBeGreaterThan(0)
  })

  test('alpha needs --yes off a terminal', async () => {
    const r = await run(['release', 'android', '--track', 'alpha'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('Re-run with --yes')
    expect(lanes().map((c) => c.argv.slice(2).join(' '))).toEqual(['android next_code'])
  })

  test('--dry-run builds but never uploads or tags', async () => {
    const r = await run(['release', 'android', '--track', 'beta', '--dry-run', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toMatchObject({ dryRun: true, uploaded: false })
    expect(lanes().map((c) => c.argv.slice(2).join(' '))).toEqual(['android next_code', 'android build'])
    expect(sh(['git', 'tag'])).toBe('')
  })

  test('dirty tree → exit 4 before any lane', async () => {
    writeFileSync(join(f.dir, 'client/gradle/libs.versions.toml'), 'x = 1\n', { flag: 'a' })
    const r = await run(['release', 'android', '--track', 'internal'])
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('Working tree is not clean')
    expect(lanes()).toEqual([])
  })

  test('disallowed branch → exit 4', async () => {
    sh(['git', 'switch', '-qc', 'feature/x'])
    const r = await run(['release', 'android', '--track', 'internal'])
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('Releases run from main, release/*')
  })

  test('missing secrets → exit 3 with the canonical names', async () => {
    const r = await run(['release', 'android', '--track', 'internal'], {
      PLAY_SERVICE_ACCOUNT_BASE64: '',
      ANDROID_KEYSTORE_BASE64: '',
    })
    expect(r.code).toBe(3)
    expect(r.stderr).toContain('Missing release secrets: PLAY_SERVICE_ACCOUNT_BASE64')
  })

  test('failing preflight → exit 4; --skip bypasses it', async () => {
    const bad = await run(['release', 'android', '--track', 'internal'], { PREFLIGHT_FAIL: '1' })
    expect(bad.code).toBe(4)
    expect(bad.stderr).toContain('demo failed for android internal 1.4.0')
    expect(lanes()).toEqual([])
    const ok = await run(['release', 'android', '--track', 'internal', '--skip', 'demo', '--json'], {
      PREFLIGHT_FAIL: '1',
    })
    expect(ok.code).toBe(0)
  })

  test('a failing upload exits 1 and creates no tag', async () => {
    f.script(
      'bundle',
      'case "$*" in *upload_play*) echo boom; exit 1;; *build*) echo KIT_ARTIFACT_AAB=/tmp/a.aab;; esac; exit 0',
    )
    const r = await run(['release', 'android', '--track', 'internal', '--code', '5'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('boom')
    expect(sh(['git', 'tag'])).toBe('')
  })
  test('android prod --listing pushes the listing once the build is in', async () => {
    withListings()
    const r = await run(['release', 'android', '-t', 'prod', '--code', '100', '--listing', '--json'], {
      GITHUB_ACTIONS: 'true',
    })
    expect(r.code).toBe(0)
    const calls = lanes()
    expect(calls.map((c) => c.argv.slice(2).join(' '))).toEqual([
      'android build',
      'android upload_play',
      'android metadata_push',
    ])
    expect(calls[2]!.env).toMatchObject({
      KIT_METADATA_PATH: expect.stringMatching(/client\/fastlane\/metadata\/android$/),
      KIT_METADATA_TEXT: '1',
      KIT_METADATA_SCREENSHOTS: '0',
    })
  })

  test('--listing needs prod, and a metadata directory', async () => {
    const beta = await run(['release', 'android', '-t', 'beta', '--listing', '--yes'])
    expect(beta.code).toBe(2)
    expect(beta.stderr).toContain('--listing needs --track prod')
    const none = await run(['release', 'android', '-t', 'prod', '--listing'], { GITHUB_ACTIONS: 'true' })
    expect(none.code).toBe(2)
    expect(none.stderr).toContain('No release.android.metadata')
    expect(lanes()).toEqual([])
  })

  test('a failed listing push warns: the release stands, tagged, and --json reports it', async () => {
    withListings()
    f.script(
      'bundle',
      `echo "{\\"argv\\":[\\"exec\\",\\"fastlane\\",\\"$3\\",\\"$4\\"]}" >> "${laneLog}"
case "$*" in
  *"android build"*) echo "KIT_ARTIFACT_AAB=/tmp/app.aab" ;;
  *"android metadata_push"*) echo "Google Api Error"; exit 1 ;;
esac
exit 0`,
    )
    const r = await run(['release', 'android', '-t', 'prod', '--code', '100', '--listing', '--json'], {
      GITHUB_ACTIONS: 'true',
    })
    expect(r.code).toBe(0)
    const json = JSON.parse(r.stdout)
    expect(json).toMatchObject({ ok: true, uploaded: true, tag: 'android/v1.4.0+100' })
    expect(json.post).toEqual([expect.objectContaining({ title: 'push Google Play listing', ok: false })])
    expect(r.stderr).toContain('push Google Play listing failed after the upload (the release stands)')
  })
})

describe.if(process.platform === 'darwin')('kit release ios', () => {
  test('beta: groups from config, sentry upload, secrets redacted', async () => {
    const r = await run(['release', 'ios', '--track', 'beta', '--yes', '--json', '--verbose'])
    expect(r.code).toBe(0)
    const calls = lanes()
    expect(calls.map((c) => c.argv.slice(2).join(' '))).toEqual([
      'ios next_build',
      'ios build',
      'ios upload_testflight',
      'ios upload_symbols',
    ])
    const [, build, upload, symbols] = calls
    expect(build!.env).toMatchObject({
      KIT_IOS_BUNDLE_IDS: 'app.example,app.example.widget',
      KIT_IOS_BUNDLE_ID: 'app.example',
      KIT_IOS_TEAM_ID: 'TEAM123',
      KIT_IOS_SCHEME: 'iosApp',
      KIT_IOS_VERSION: '1.4.0',
      KIT_IOS_BUILD: '7',
      MATCH_PASSWORD: 'match-pass-value',
    })
    expect(build!.env.KIT_IOS_OUTPUT).toEndWith('/App.ipa')
    expect(build!.env.KIT_ASC_KEY_PATH).toEndWith('asc-key.p8')
    expect(upload!.env).toMatchObject({ KIT_TESTFLIGHT_GROUPS: 'Beta Testers', KIT_IOS_IPA: '/tmp/App.ipa' })
    expect(symbols!.env).toMatchObject({ KIT_IOS_DSYM: '/tmp/App.dSYM.zip', KIT_SENTRY_ORG: 'org' })
    expect(r.stderr).not.toContain('match-pass-value')
    expect(JSON.parse(r.stdout).tag).toBe('ios/v1.4.0+7')
  })

  test('sentry set and no SENTRY_AUTH_TOKEN → exit 3 before any lane', async () => {
    const r = await run(['release', 'ios', '--track', 'beta', '--yes'], { SENTRY_AUTH_TOKEN: '' })
    expect(r.code).toBe(3)
    expect(r.stderr).toContain('Missing release secrets: SENTRY_AUTH_TOKEN')
    expect(lanes()).toEqual([])
  })

  test('ios prod --listing sends the listing in the upload that submits', async () => {
    withListings()
    const args = ['release', 'ios', '-t', 'prod', '--notes', 'New things', '--json']
    const r = await run([...args, '--listing'], { GITHUB_ACTIONS: 'true', KIT_METADATA_SCREENSHOTS: '1' })
    expect(r.code).toBe(0)
    const upload = lanes().find((c) => c.argv.slice(2).join(' ') === 'ios upload_appstore')!
    expect(upload.env).toMatchObject({
      KIT_RELEASE_LISTING: '1',
      KIT_METADATA_PATH: expect.stringMatching(/client\/fastlane\/metadata$/),
      KIT_SCREENSHOTS_PATH: expect.stringMatching(/client\/fastlane\/screenshots$/),
      KIT_METADATA_TEXT: '1',
      // No screenshots in the repo: the store's stay, whatever the shell says.
      KIT_METADATA_SCREENSHOTS: '0',
    })
    expect(JSON.parse(r.stdout).listing.files).toEqual(['client/fastlane/metadata/en-US/description.txt'])

    // Without the flag, a stray value in the shell does not turn it on.
    writeFileSync(laneLog, '')
    const plain = await run(args, { GITHUB_ACTIONS: 'true', KIT_RELEASE_LISTING: '1' })
    expect(plain.code).toBe(0)
    const again = lanes().find((c) => c.argv.slice(2).join(' ') === 'ios upload_appstore')!
    expect(again.env.KIT_RELEASE_LISTING).toBe('0')
    expect(again.env.KIT_METADATA_PATH).toBeUndefined()
  })

  test('prod needs --notes', async () => {
    const r = await run(['release', 'ios', '--track', 'prod'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('--track prod needs --notes')
  })

  test('prod: phased by default; release.ios.phasedRelease false turns it off', async () => {
    const args = ['release', 'ios', '-t', 'prod', '--notes', 'New things', '--build', '9']
    const upload = () => lanes().find((c) => c.argv.slice(2).join(' ') === 'ios upload_appstore')!
    // A stray value in the shell does not decide it.
    const on = await run(args, { GITHUB_ACTIONS: 'true', KIT_APPSTORE_PHASED: '0' })
    expect(on.code).toBe(0)
    expect(on.stderr).toContain('App Store (phased, manual release)')
    expect(upload().env.KIT_APPSTORE_PHASED).toBe('1')

    const config = join(f.dir, 'kit.config.ts')
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace("output: 'App.ipa',", "output: 'App.ipa', phasedRelease: false,"),
    )
    sh(['git', 'commit', '-qam', 'chore: no phased release'])
    sh(['git', 'push', '-q', 'origin', 'main'])
    writeFileSync(laneLog, '')
    const off = await run([...args, '--build', '10'], { GITHUB_ACTIONS: 'true' })
    expect(off.code).toBe(0)
    expect(off.stderr).toContain('App Store (manual release)')
    expect(upload().env.KIT_APPSTORE_PHASED).toBe('0')
  })
})

// release.before: kit commands that run first among the preflight steps, from a clean tree.
describe('release.before', () => {
  const OUT = 'app-env.properties'
  const names = () => lanes().map((c) => c.argv.slice(2).join(' '))

  function withBefore(before: string[], ignore = true) {
    const config = join(f.dir, 'kit.config.ts')
    const env = `  env: { outputs: { '${OUT}': { vars: { MODE: 'ci' } } } },`
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace(
        '  release: {',
        `${env}\n  release: {\n    before: ${JSON.stringify(before)},`,
      ),
    )
    if (ignore) writeFileSync(join(f.dir, '.gitignore'), `${OUT}\n`, { flag: 'a' })
    sh(['git', 'add', '-A'])
    sh(['git', 'commit', '-qm', 'chore: before'])
    sh(['git', 'push', '-q', 'origin', 'main'])
  }

  test('env sync renders the output before the build lane (after the tree checks)', async () => {
    withBefore(['env sync'])
    const r = await run(['release', 'android', '--track', 'internal', '--json'])
    expect(r.code).toBe(0)
    expect(readFileSync(join(f.dir, OUT), 'utf8')).toContain('MODE=ci')
    expect(names()[0]).toBe('android next_code')
  })

  test('runs ahead of a custom preflight, which runs ahead of the lanes', async () => {
    mkdirSync(join(f.dir, '.kit/preflight'), { recursive: true })
    writeFileSync(
      join(f.dir, '.kit/preflight/order.ts'),
      `import { appendFileSync, existsSync } from 'node:fs'
export default {
  title: 'order check',
  check() {
    appendFileSync('.order.log', existsSync('${OUT}') ? 'saw before-output\\n' : 'saw nothing\\n')
  },
}
`,
    )
    writeFileSync(join(f.dir, '.gitignore'), '.order.log\n', { flag: 'a' })
    withBefore(['env sync'])
    const config = join(f.dir, 'kit.config.ts')
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace(
        "preflight: ['.kit/preflight/check.ts']",
        "preflight: ['.kit/preflight/check.ts', '.kit/preflight/order.ts']",
      ),
    )
    sh(['git', 'add', '-A'])
    sh(['git', 'commit', '-qm', 'chore: order'])
    const r = await run(['release', 'android', '--track', 'internal', '--json'])
    expect(r.code).toBe(0)
    expect(readFileSync(join(f.dir, '.order.log'), 'utf8')).toBe('saw before-output\n')
    expect(names()[0]).toBe('android next_code')
  })

  test('--json and --dry-run keep stdout one JSON document', async () => {
    withBefore(['env sync'])
    const json = await run(['release', 'android', '--track', 'internal', '--json'])
    expect(json.code).toBe(0)
    expect(JSON.parse(json.stdout)).toMatchObject({ platform: 'android' })
    const dry = await run(['release', 'android', '--track', 'internal', '--dry-run', '--json'])
    expect(dry.code).toBe(0)
    expect(JSON.parse(dry.stdout)).toMatchObject({ platform: 'android', dryRun: true })
  })

  test('a failing step names the command, not the store lookup', async () => {
    withBefore(['env sync no-such-output'])
    const r = await run(['release', 'android', '--track', 'internal'])
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('release.before runs `kit env sync no-such-output`')
    expect(r.stderr).not.toContain('store lookup')
  })

  test('config rejects a quoted entry and a `kit ` prefix', async () => {
    for (const bad of ['env sync "a b"', 'kit env sync']) {
      withBefore([bad])
      const r = await run(['release', 'android', '--track', 'internal'])
      expect(r.code).toBe(3)
      expect(r.stderr).toContain('without the `kit` prefix')
    }
  })

  test('a failing step exits 4 and no lane runs', async () => {
    withBefore(['env sync no-such-output'])
    const r = await run(['release', 'android', '--track', 'internal'])
    expect(r.code).toBe(4)
    expect(lanes()).toEqual([])
  })

  test('a step that leaves an unignored file exits 4 with the gitignore hint', async () => {
    withBefore(['env sync'], false)
    const r = await run(['release', 'android', '--track', 'internal'])
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('A release.before step or a preflight left uncommitted files')
    expect(r.stderr).toContain(OUT)
    // Only the build-number lookup ran: nothing was built.
    expect(names()).toEqual(['android next_code'])
  })

  test('release promote does not run it', async () => {
    withBefore(['env sync'])
    await run(['release', 'promote', 'android', '--from', 'alpha', '--to', 'beta', '--yes'])
    expect(existsSync(join(f.dir, OUT))).toBe(false)
  })

  test.if(process.platform === 'darwin')('release mobile runs it once', async () => {
    // A repo command that records each run, so the count is visible.
    mkdirSync(join(f.dir, '.kit/commands'), { recursive: true })
    writeFileSync(
      join(f.dir, '.kit/commands/mark.ts'),
      "import { appendFileSync } from 'node:fs'\nexport default { description: 'mark', args: {}, run() { appendFileSync('.mark.log', 'x\\n') } }\n",
    )
    writeFileSync(join(f.dir, '.gitignore'), '.mark.log\n', { flag: 'a' })
    withBefore(['mark'])
    const r = await run(['release', 'mobile', '-t', 'beta', '--yes', '--json'], { GITHUB_ACTIONS: 'true' })
    expect(r.code).toBe(0)
    expect(readFileSync(join(f.dir, '.mark.log'), 'utf8')).toBe('x\n')
  })
})

describe.if(process.platform === 'darwin')('kit release mobile', () => {
  const names = () => lanes().map((c) => c.argv.slice(2).join(' '))

  test('prod: both preflights, then Android, then iOS; one --json document', async () => {
    const r = await run(
      ['release', 'mobile', '-t', 'prod', '--notes', 'Bug fixes', '--rollout', '1', '--json'],
      { GITHUB_ACTIONS: 'true' },
    )
    expect(r.code).toBe(0)
    expect(names()).toEqual([
      'android next_code',
      'ios next_build',
      'android build',
      'android upload_play',
      'ios build',
      'ios upload_appstore',
      'ios upload_symbols',
    ])
    const doc = JSON.parse(r.stdout)
    expect(doc).toMatchObject({
      ok: true,
      track: 'prod',
      releases: [
        { platform: 'android', build: 42, tag: 'android/v1.4.0+42', uploaded: true, notes: 'Bug fixes' },
        { platform: 'ios', build: 7, tag: 'ios/v1.4.0+7', uploaded: true, notes: 'Bug fixes' },
      ],
    })
    const calls = lanes()
    expect(calls[3]!.env.KIT_PLAY_ROLLOUT).toBe('1')
    expect(calls[5]!.env.KIT_RELEASE_NOTES).toBe('Bug fixes')
    const tags = sh(['git', 'ls-remote', '--tags', 'origin'])
    expect(tags).toContain('refs/tags/android/v1.4.0+42')
    expect(tags).toContain('refs/tags/ios/v1.4.0+7')
  })

  test('one confirmation names both; declined, nothing is built', async () => {
    const r = await run(['release', 'mobile', '--track', 'alpha'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('App android 1.4.0 (42) → Play alpha')
    expect(r.stderr).toContain('App ios 1.4.0 (7) → TestFlight group "alpha"')
    expect(names()).toEqual(['android next_code', 'ios next_build'])
  })

  test('a failed Android upload stops before iOS', async () => {
    f.script(
      'bundle',
      `[ "$1" = exec ] && echo '{"argv":["exec","fastlane","'$3'","'$4'"],"cwd":"","env":{}}' >> "${laneLog}"
case "$*" in
  *"android next_code"*) echo "KIT_NEXT_CODE=42" ;;
  *"ios next_build"*) echo "KIT_NEXT_BUILD=7" ;;
  *"android build"*) echo "KIT_ARTIFACT_AAB=/tmp/app.aab" ;;
  *"android upload_play"*) echo "Play said no" >&2; exit 1 ;;
esac
exit 0`,
    )
    const r = await run(['release', 'mobile', '-t', 'internal', '--json'])
    expect(r.code).toBe(1)
    expect(names()).toEqual(['android next_code', 'ios next_build', 'android build', 'android upload_play'])
    const doc = JSON.parse(r.stdout)
    expect(doc.ok).toBe(false)
    expect(doc.releases.map((x: { platform: string }) => x.platform)).toEqual(['android'])
    expect(r.stderr).toContain('iOS was not released')
    expect(sh(['git', 'tag'])).toBe('')
  })
})

test('kit release mobile needs both platforms', async () => {
  const config = join(f.dir, 'kit.config.ts')
  writeFileSync(config, readFileSync(config, 'utf8').replace(/    ios: \{[\s\S]*?\n    \},\n/, ''))
  sh(['git', 'commit', '-qam', 'chore: android only'])
  const r = await run(['release', 'mobile', '-t', 'internal'])
  expect(r.code).toBe(3)
  expect(r.stderr).toContain('kit.config.ts has no release.ios')
  expect(lanes()).toEqual([])
})

describe('kit version', () => {
  test('show --json', async () => {
    const r = await run(['version', 'show', '--json'])
    expect(r.code).toBe(0)
    expect(
      JSON.parse(r.stdout).versions.map((v: { name: string; version: string }) => [v.name, v.version]),
    ).toEqual([
      ['ios', '1.4.0'],
      ['android', '1.4.0'],
      ['api', '2.0.1'],
    ])
  })

  test('bump minor (all) edits only the version values, commits and pushes', async () => {
    const before = readFileSync(join(f.dir, 'client/gradle/libs.versions.toml'), 'utf8')
    const r = await run(['version', 'bump', 'minor', '--yes', '--json'])
    expect(r.code).toBe(0)
    const after = readFileSync(join(f.dir, 'client/gradle/libs.versions.toml'), 'utf8')
    expect(after).toBe(
      before
        .replace('app-ios-version = "1.4.0"', 'app-ios-version = "1.5.0"')
        .replace('app-android-version = "1.4.0"', 'app-android-version = "1.5.0"'),
    )
    expect(sh(['git', 'log', '-1', '--format=%s'])).toBe('chore(release): ios 1.5.0, android 1.5.0')
    expect(readFileSync(join(f.dir, 'client/ios/Configuration/Config.xcconfig'), 'utf8')).toContain(
      'MARKETING_VERSION = 1.5.0 // app version',
    )
    expect(sh(['git', 'show', '--name-only', '--format=', 'HEAD']).split('\n').sort()).toEqual([
      'client/gradle/libs.versions.toml',
      'client/ios/Configuration/Config.xcconfig',
    ])
    expect(sh(['git', 'status', '--porcelain'])).toBe('')
    expect(JSON.parse(r.stdout)).toMatchObject({ pushed: true, branch: 'main' })
    expect(sh(['git', 'rev-parse', 'origin/main'])).toBe(sh(['git', 'rev-parse', 'HEAD']))
  })

  test('bump without --yes off a terminal refuses before writing anything', async () => {
    const head = sh(['git', 'rev-parse', 'HEAD'])
    const r = await run(['version', 'bump', 'patch'])
    expect(r.code).toBe(2)
    expect(sh(['git', 'rev-parse', 'HEAD'])).toBe(head)
    expect(sh(['git', 'status', '--porcelain'])).toBe('')
  })

  test('bump patch --platform api --no-push keeps single quotes', async () => {
    const r = await run(['version', 'bump', 'patch', '--platform', 'api', '--no-push'])
    expect(r.code).toBe(0)
    expect(readFileSync(join(f.dir, 'client/gradle/libs.versions.toml'), 'utf8')).toContain(
      "api-version = '2.0.2'",
    )
    expect(sh(['git', 'rev-parse', 'origin/main'])).not.toBe(sh(['git', 'rev-parse', 'HEAD']))
  })

  test('bump --dry-run changes nothing', async () => {
    const r = await run(['version', 'bump', 'major', '--platform', 'ios', '--dry-run', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).changes).toEqual([{ name: 'ios', from: '1.4.0', to: '2.0.0' }])
    expect(sh(['git', 'status', '--porcelain'])).toBe('')
  })

  test('bump with an untracked xcconfig refuses and writes nothing', async () => {
    sh(['git', 'rm', '-q', '--cached', 'client/ios/Configuration/Config.xcconfig'])
    sh(['git', 'commit', '-qm', 'untrack'])
    writeFileSync(join(f.dir, '.git/info/exclude'), 'client/ios/Configuration/Config.xcconfig\n')
    const head = sh(['git', 'rev-parse', 'HEAD'])
    const r = await run(['version', 'bump', 'patch', '--platform', 'ios', '--pr'])
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('is not tracked by git')
    expect(sh(['git', 'rev-parse', 'HEAD'])).toBe(head)
    expect(sh(['git', 'branch', '--show-current'])).toBe('main')
    expect(sh(['git', 'status', '--porcelain'])).toBe('')
  })

  test('drift between the TOML and the xcconfig: bump, release and doctor refuse', async () => {
    const xc = join(f.dir, 'client/ios/Configuration/Config.xcconfig')
    writeFileSync(xc, readFileSync(xc, 'utf8').replace('1.4.0', '1.3.9'))
    sh(['git', 'commit', '-qam', 'drift'])
    const bump = await run(['version', 'bump', 'patch', '--platform', 'ios', '--yes'])
    expect(bump.code).toBe(4)
    expect(bump.stderr).toContain('iOS version drift before the bump')
    const doctor = await run(['doctor', '--json'])
    expect(
      JSON.parse(doctor.stdout).checks.find((c: { id: string }) => c.id === 'ios-version'),
    ).toMatchObject({
      status: 'fail',
    })
    if (process.platform === 'darwin') {
      const rel = await run(['release', 'ios', '--track', 'internal'])
      expect(rel.code).toBe(4)
      expect(rel.stderr).toContain('iOS version drift')
      expect(lanes()).toEqual([])
    }
  })

  test('bad level → exit 2; unknown platform → exit 2', async () => {
    expect((await run(['version', 'bump', 'huge'])).code).toBe(2)
    const r = await run(['version', 'bump', 'patch', '--platform', 'web'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('Known: ios, android, api')
  })
})

describe('kit release <service>', () => {
  test('builds, deploys, tags api/v<version>', async () => {
    const r = await run(['release', 'api', '--yes', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toMatchObject({
      service: 'api',
      version: '2.0.1',
      tag: 'api/v2.0.1',
      tagPushed: true,
      ms: expect.any(Number),
      steps: expect.arrayContaining([{ title: 'deploy', ok: true, ms: expect.any(Number) }]),
    })
    const again = await run(['release', 'api', '--yes'])
    expect(again.code).toBe(4)
    expect(again.stderr).toContain('kit version bump patch --platform api')
  })

  test('shows in help', async () => {
    const r = await run(['release', '--help'])
    expect(r.stdout + r.stderr).toContain('api')
  })
})

describe('kit fastlane', () => {
  test('passes args through with the kit env and the key files', async () => {
    const r = await run(['fastlane', 'lanes', '--json'])
    expect(r.code).toBe(0)
    const [call] = lanes()
    expect(call!.argv).toEqual(['exec', 'fastlane', 'lanes', '--json'])
    expect(call!.env.KIT_ASC_KEY_PATH).toEndWith('asc-key.p8')
    expect(call!.env.KIT_PLAY_JSON_KEY).toEndWith('play.json')
    expect(call!.env.FL_REPORT_PATH).toContain('kit-fastlane-')
  })

  test('-h prints kit usage without running fastlane', async () => {
    const r = await run(['fastlane', '--help'])
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('kit fastlane [args…]')
    expect(lanes()).toEqual([])
  })
})

test('--json failures still write one document', async () => {
  const f2 = fixture('release', [])
  try {
    const r = await f2.kit(['version', 'bump', 'huge', '--json'])
    expect(r.code).toBe(2)
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, exitCode: 2 })
  } finally {
    f2.cleanup()
  }
})

describe.if(process.platform === 'darwin')('kit release ios scheme', () => {
  const PROJECT = 'client/ios/iosApp.xcodeproj'
  const SCHEME = `${PROJECT}/xcshareddata/xcschemes/iosApp.xcscheme`
  const pbx = (target: string) => `
\t\tA49CFD63DEA202D2D91DB9D3 /* App.app */ = {isa = PBXFileReference; explicitFileType = wrapper.application; path = App.app; sourceTree = BUILT_PRODUCTS_DIR; };
\t\tEBADC742E15BFA0F64A10094 /* ${target} */ = {
\t\t\tisa = PBXNativeTarget;
\t\t\tname = ${target};
\t\t\tproductReference = A49CFD63DEA202D2D91DB9D3 /* App.app */;
\t\t};
`
  // A fresh checkout of a project whose schemes are git-ignored: a pbxproj and no xcschemes folder.
  function project(target: string) {
    mkdirSync(join(f.dir, PROJECT), { recursive: true })
    writeFileSync(join(f.dir, PROJECT, 'project.pbxproj'), pbx(target))
    writeFileSync(join(f.dir, '.gitignore'), '**/xcshareddata/xcschemes/\n', { flag: 'a' })
    sh(['git', 'add', '-A'])
    sh(['git', 'commit', '-qm', 'chore: ios project'])
    sh(['git', 'push', '-q', 'origin', 'main'])
    // The build lane fails the way gym does when the scheme file is not there.
    f.script(
      'bundle',
      `echo "{\\"argv\\":[\\"exec\\",\\"fastlane\\",\\"$3\\",\\"$4\\"]}" >> "${laneLog}"
case "$*" in
  *next_build*) echo KIT_NEXT_BUILD=7 ;;
  *"ios build"*) test -f "$KIT_IOS_PROJECT/xcshareddata/xcschemes/$KIT_IOS_SCHEME.xcscheme" || { echo "Couldn't find specified scheme"; exit 1; }
    echo KIT_ARTIFACT_IPA=/tmp/App.ipa ;;
esac
exit 0`,
    )
  }

  test('no xcschemes folder: the build runs with the scheme in place', async () => {
    project('iosApp')
    expect(existsSync(join(f.dir, PROJECT, 'xcshareddata'))).toBe(false)
    const r = await run(['release', 'ios', '--track', 'internal', '--json'], { SENTRY_AUTH_TOKEN: 'x' })
    expect(r.code).toBe(0)
    expect(lanes().map((c) => c.argv.slice(2).join(' '))).toContain('ios build')
    const scheme = readFileSync(join(f.dir, SCHEME), 'utf8')
    expect(scheme).toContain('BlueprintName = "iosApp"')
    expect(scheme).toContain('BuildableName = "App.app"')
    expect(JSON.parse(r.stdout).tag).toBe('ios/v1.4.0+7')
  })

  test('no scheme file and no target of that name: exit 4 before the build', async () => {
    project('other')
    const r = await run(['release', 'ios', '--track', 'internal'])
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('release.ios.scheme "iosApp" is not a shared scheme')
    expect(r.stderr).toContain(SCHEME)
    expect(lanes().map((c) => c.argv.slice(2).join(' '))).not.toContain('ios build')
  })
})

describe.if(process.platform === 'darwin')('kit release ios post steps', () => {
  test('a failed dSYM upload warns; the release is tagged and exits 0', async () => {
    f.script(
      'bundle',
      `case "$*" in
  *next_build*) echo KIT_NEXT_BUILD=9 ;;
  *"ios build"*) echo KIT_ARTIFACT_IPA=/tmp/App.ipa; echo KIT_ARTIFACT_DSYM=/tmp/App.dSYM.zip ;;
  *upload_symbols*) echo "sentry down"; exit 1 ;;
esac
exit 0`,
    )
    const r = await run(['release', 'ios', '--track', 'internal', '--json'])
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.stdout)
    expect(doc).toMatchObject({
      uploaded: true,
      tag: 'ios/v1.4.0+9',
      post: [{ title: 'upload dSYMs', ok: false }],
    })
    expect(r.stderr).toContain('upload dSYMs failed after the upload')
    expect(sh(['git', 'tag'])).toBe('ios/v1.4.0+9')
  })

  test('a failed store upload still uploads the dSYMs; no tag, exit 1', async () => {
    f.script(
      'bundle',
      `echo "$*" >> "${laneLog}.argv"
case "$*" in
  *next_build*) echo KIT_NEXT_BUILD=9 ;;
  *"ios build"*) echo KIT_ARTIFACT_IPA=/tmp/App.ipa; echo KIT_ARTIFACT_DSYM=/tmp/App.dSYM.zip ;;
  *upload_testflight*) echo "uploaded, then the submit failed"; exit 1 ;;
esac
exit 0`,
    )
    const r = await run(['release', 'ios', '--track', 'internal', '--json'])
    expect(r.code).toBe(1)
    const doc = JSON.parse(r.stdout)
    expect(doc).toMatchObject({ ok: false, uploaded: false, post: [{ title: 'upload dSYMs', ok: true }] })
    expect(readFileSync(`${laneLog}.argv`, 'utf8')).toContain('ios upload_symbols')
    expect(sh(['git', 'tag'])).toBe('')
  })

  test('a failed build uploads no dSYMs', async () => {
    f.script(
      'bundle',
      `echo "$*" >> "${laneLog}.argv"
case "$*" in
  *next_build*) echo KIT_NEXT_BUILD=9 ;;
  *"ios build"*) echo "no signing"; exit 1 ;;
esac
exit 0`,
    )
    const r = await run(['release', 'ios', '--track', 'internal', '--json'])
    expect(r.code).toBe(1)
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, post: [] })
    expect(readFileSync(`${laneLog}.argv`, 'utf8')).not.toContain('upload_symbols')
  })
})

describe('versions.commitMessage', () => {
  test('bump uses the template for the commit and the --json commit field', async () => {
    const config = join(f.dir, 'kit.config.ts')
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace(
        'versions: {',
        "versions: {\n    commitMessage: 'chore(release): {changes} [skip-ci]',",
      ),
    )
    sh(['git', 'commit', '-qam', 'chore: commit message'])
    sh(['git', 'push', '-q', 'origin', 'main'])
    const r = await run(['version', 'bump', 'minor', '--yes', '--json'])
    expect(r.code).toBe(0)
    expect(sh(['git', 'log', '-1', '--format=%s'])).toBe('chore(release): ios 1.5.0, android 1.5.0 [skip-ci]')
    expect(JSON.parse(r.stdout).commit).toBe('chore(release): ios 1.5.0, android 1.5.0 [skip-ci]')
  })
})

describe('kit release --since', () => {
  test('android: the default notes list only the commits after the ref', async () => {
    const first = sh(['git', 'rev-list', '--max-parents=0', 'HEAD'])
    const r = await run(['release', 'android', '--track', 'internal', '--since', first, '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).notes).toBe('- fix: second')
  })

  test('an unknown ref or --notes with it is a usage error before any lane', async () => {
    const nope = await run(['release', 'android', '--track', 'internal', '--since', 'nope'])
    expect(nope.code).toBe(2)
    expect(nope.stderr).toContain('--since nope is not a commit in this repo')
    const both = await run(['release', 'android', '--track', 'internal', '--since', 'HEAD', '--notes', 'y'])
    expect(both.code).toBe(2)
    expect(both.stderr).toContain('--since and --notes conflict')
    expect(lanes()).toEqual([])
  })

  test.if(process.platform === 'darwin')('mobile: both platforms use it', async () => {
    const first = sh(['git', 'rev-list', '--max-parents=0', 'HEAD'])
    const r = await run(['release', 'mobile', '-t', 'internal', '--since', first, '--json'], {
      GITHUB_ACTIONS: 'true',
    })
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.stdout) as { releases: { notes: string }[] }
    expect(doc.releases.map((x) => x.notes)).toEqual(['- fix: second', '- fix: second'])
  })
})

describe('kit release --since validation', () => {
  test('an option-looking ref is refused and runs nothing', async () => {
    const r = await run(['release', 'android', '--track', 'internal', '--since=--output=x'])
    expect(r.code).toBe(2)
    expect(existsSync(join(f.dir, 'x'))).toBe(false)
    expect(lanes()).toEqual([])
  })

  test('a revision expression that names no commit is a usage error before any lane', async () => {
    const r = await run(['release', 'android', '--track', 'internal', '--since', '^HEAD'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('is not a commit in this repo')
    expect(lanes()).toEqual([])
  })

  test('a ref off this branch is not an ancestor of HEAD', async () => {
    sh(['git', 'switch', '-q', '-c', 'side', 'HEAD~1'])
    sh(['git', 'commit', '-qm', 'feat: side', '--allow-empty'])
    const side = sh(['git', 'rev-parse', 'HEAD'])
    sh(['git', 'switch', '-q', 'main'])
    const r = await run(['release', 'android', '--track', 'internal', '--since', side])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('is not an ancestor of HEAD')
    expect(lanes()).toEqual([])
  })

  test('in a shallow clone the hint asks for full history', async () => {
    const first = sh(['git', 'rev-list', '--max-parents=0', 'HEAD'])
    writeFileSync(join(f.dir, '.git/shallow'), `${sh(['git', 'rev-parse', 'HEAD'])}\n`)
    const r = await run(['release', 'android', '--track', 'internal', '--since', first])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('shallow')
    expect(r.stderr).toContain('git fetch --unshallow')
    expect(lanes()).toEqual([])
  })
})
