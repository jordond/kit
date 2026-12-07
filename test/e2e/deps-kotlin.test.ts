import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

/**
 * `kit deps` in a Kotlin toolchain app: the catalog, the module.yaml files and the wrapper, resolved
 * against a local Maven repository. Nothing here reaches the network: `KIT_MAVEN_REPOS` and the
 * wrapper's download root both point at the server below.
 */

const PUBLISHED: Record<string, string[]> = {
  'm/androidx/room3/room3-runtime': ['3.0.2', '3.0.3', '3.1.0-alpha04'],
  'm/androidx/sqlite/sqlite-bundled': ['2.7.1', '2.8.0'],
  'm/org/jetbrains/kotlinx/kotlinx-datetime': [
    '0.8.0',
    '0.9.0',
    '0.8.0-0.6.x-compat',
    '0.9.0-0.6.x-compat',
    '0.10.0-RC-0.6.x-compat',
  ],
  'm/org/jetbrains/kotlin/kotlin-stdlib': ['2.4.20', '2.4.21', '2.5.0-RC2'],
  'm/com/google/guava/guava': ['33.4.0-jre', '33.5.0-jre', '33.5.0-android', '34.0.0'],
  'cli/org/jetbrains/kotlin/kotlin-cli': ['0.14.1', '0.15.0-dev-4676'],
}

const DIST = new TextEncoder().encode('fixed dist bytes')
const DIST_SHA = createHash('sha256').update(DIST).digest('hex')
const DIST_PATH = 'cli/org/jetbrains/kotlin/kotlin-cli/0.14.1/kotlin-cli-0.14.1-dist.tgz'

// What the server answers for `<dist>.sha256`: the real sha, another, a status, or a missing file.
let sidecar: 'match' | 'mismatch' | 404 | 500 = 404
let fx: Fixture
let maven: ReturnType<typeof Bun.serve>
let requests: string[]

beforeEach(() => {
  requests = []
  sidecar = 404
  maven = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname.replace(/^\/|\/maven-metadata\.xml$/g, '')
      requests.push(path)
      if (path === DIST_PATH) return new Response(DIST)
      if (path === `${DIST_PATH}.sha256`) {
        if (sidecar === 404 || sidecar === 500) return new Response('x', { status: sidecar })
        return new Response(`${sidecar === 'match' ? DIST_SHA : 'b'.repeat(64)}  kotlin-cli.tgz\n`)
      }
      const versions = PUBLISHED[path]
      if (!versions) return new Response('not found', { status: 404 })
      const list = versions.map((v) => `<version>${v}</version>`).join('')
      return new Response(`<metadata><versioning><versions>${list}</versions></versioning></metadata>`)
    },
  })
  fx = fixture('deps-toolchain', [])
  const wrapper = join(fx.dir, 'kotlin')
  writeFileSync(
    wrapper,
    readFileSync(wrapper, 'utf8').replace(
      'https://packages.example.test/maven/p/toolchain',
      `http://localhost:${maven.port}/cli`,
    ),
  )
})
afterEach(() => {
  fx.cleanup()
  void maven.stop(true)
})

const env = () => ({ KIT_MAVEN_REPOS: `http://localhost:${maven.port}/m` })
interface Row {
  name: string
  current: string
  stable?: string
  prerelease?: string
  outdated: boolean
  where: string
  file: string
  error?: string
}
const rows = async (args: string[] = []) => {
  const r = await fx.kit(['deps', ...args, '--json'], { env: env() })
  return { r, doc: JSON.parse(r.stdout) as { ok: boolean; kotlin: Row[]; dirs?: unknown[] } }
}

describe('kit deps: Kotlin toolchain versions', () => {
  test('--json: every declared version with its latest stable and prerelease', async () => {
    const { r, doc } = await rows()
    expect(r.code).toBe(0)
    expect(doc.dirs).toEqual([])
    const at = (where: string, file = 'libs.versions.toml') =>
      doc.kotlin.find((k) => k.where === where && k.file === file)
    expect(at('versions.room')).toMatchObject({
      name: 'androidx.room3:room3-runtime',
      current: '3.0.3',
      stable: '3.0.3',
      prerelease: '3.1.0-alpha04',
      outdated: false,
    })
    expect(at('versions.sqlite')).toMatchObject({ stable: '2.8.0', outdated: true })
    expect(at('settings.kotlin.version', 'templates/common.module-template.yaml')).toMatchObject({
      name: 'org.jetbrains.kotlin:kotlin-stdlib',
      current: '2.4.21',
      stable: '2.4.21',
      prerelease: '2.5.0-RC2',
      outdated: false,
    })
    expect(at('kotlin_cli_version', 'kotlin')).toMatchObject({
      current: '0.14.1',
      stable: '0.14.1',
      prerelease: '0.15.0-dev-4676',
      outdated: false,
    })
    // The wrapper's version comes from the wrapper's own repository, not the default ones.
    expect(requests).toContain('cli/org/jetbrains/kotlin/kotlin-cli')
    expect(requests).not.toContain('m/org/jetbrains/kotlin/kotlin-cli')
  })

  test('a prerelease is never the stable update, and a suffix keeps a version on its line', async () => {
    const { doc } = await rows()
    for (const k of doc.kotlin) expect(k.stable ?? '').not.toMatch(/alpha|beta|rc|dev/i)
    const behind = doc.kotlin.find((k) => k.where === 'settings@android.kotlin.version')
    expect(behind).toMatchObject({
      current: '2.4.20',
      stable: '2.4.21',
      prerelease: '2.5.0-RC2',
      outdated: true,
    })
    expect(doc.kotlin.find((k) => k.where === 'versions.kotlinx-datetime')).toMatchObject({
      current: '0.8.0-0.6.x-compat',
      stable: '0.9.0-0.6.x-compat',
      prerelease: '0.10.0-RC-0.6.x-compat',
      outdated: true,
    })
    expect(doc.kotlin.find((k) => k.where === 'libraries.guava')).toMatchObject({
      current: '33.4.0-jre',
      stable: '33.5.0-jre',
    })
  })

  test('an artifact no repository has is a row with an error, not a failed run', async () => {
    const { r, doc } = await rows()
    expect(r.code).toBe(0)
    expect(doc.kotlin.find((k) => k.where === 'libraries.kermit')).toMatchObject({
      outdated: false,
      error: 'not found in any repository',
    })
  })

  test('the table lists what has something newer; the rest is one count', async () => {
    const r = await fx.kit(['deps'], { env: env() })
    expect(r.code).toBe(0)
    const line = (name: string) => r.stdout.split('\n').find((l) => l.includes(name)) ?? ''
    expect(line('kotlinx-datetime')).toMatch(
      /0\.8\.0-0\.6\.x-compat\s+\|\s+0\.9\.0-0\.6\.x-compat\s+\|\s+0\.10\.0-RC-0\.6\.x-compat/,
    )
    expect(line('room3-runtime')).toMatch(/3\.0\.3\s+\|\s+\|\s+3\.1\.0-alpha04/)
    expect(line('kotlin-cli')).toContain('kotlin: kotlin_cli_version')
    expect(r.stderr).toContain('not found in any repository')
    expect(r.stderr).toMatch(/\d+ up to date/)
    // Listing only: no file is rewritten.
    const src = resolve(import.meta.dir, '../fixtures/deps-toolchain/libs.versions.toml')
    expect(readFileSync(join(fx.dir, 'libs.versions.toml'), 'utf8')).toBe(readFileSync(src, 'utf8'))
  })

  test('--dry-run reads the files and looks nothing up', async () => {
    const r = await fx.kit(['deps', '--dry-run', '--json'], { env: env() })
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.stdout) as { dryRun: boolean; kotlin: Record<string, string>[] }
    expect(doc.dryRun).toBe(true)
    expect(doc.kotlin.find((k) => k.where === 'versions.room')).toEqual({
      name: 'androidx.room3:room3-runtime',
      current: '3.0.3',
      file: 'libs.versions.toml',
      where: 'versions.room',
    })
    expect(requests).toEqual([])
  })

  test('update and latest leave Kotlin versions alone and say so', async () => {
    const latest = await fx.kit(['deps', 'latest', 'room'], { env: env() })
    expect(latest.code).toBe(2)
    const named = await fx.kit(['deps', 'update', 'app'], { env: env() })
    expect(named.code).toBe(2)
    expect(named.stderr).toContain('lists Kotlin versions; `kit deps wrapper` writes the wrapper checksum')
    expect(requests).toEqual([])
  })
})

describe('kit deps: Kotlin next to per-directory npm', () => {
  let both: Fixture
  beforeEach(() => {
    both = fixture('deps-dirs', [])
    for (const f of ['libs.versions.toml', 'project.yaml', 'app', 'libs', 'templates']) {
      cpSync(resolve(import.meta.dir, '../fixtures/deps-toolchain', f), join(both.dir, f), {
        recursive: true,
      })
    }
    // The same repo as a toolchain app: `app` is its Kotlin side.
    const config = join(both.dir, 'kit.config.ts')
    writeFileSync(
      config,
      readFileSync(config, 'utf8')
        .replace("name: 'Dirs',", "name: 'Dirs',\n  toolchain: { root: '.' },")
        .replace('targets: {', "targets: {\n    app: { kind: 'kotlin', dir: '.' },"),
    )
    both.script(
      'bun',
      `case "$1" in
  outdated) printf '%s\\n' "$(basename "$PWD")" >> "${both.dir}/.bun.log"
    printf '| Package | Current | Update | Latest |\\n|---|---|---|---|\\n' ;;
  *) exec "${process.execPath}" "$@" ;;
esac`,
    )
  })
  afterEach(() => both.cleanup())
  const ran = () =>
    existsSync(join(both.dir, '.bun.log'))
      ? readFileSync(join(both.dir, '.bun.log'), 'utf8').split('\n').filter(Boolean)
      : []

  test('a bare run lists both; a target name picks one side', async () => {
    const all = await both.kit(['deps', '--json'], { env: env() })
    expect(all.code).toBe(0)
    const doc = JSON.parse(all.stdout) as { dirs: unknown[]; kotlin: Row[] }
    expect(doc.dirs).toHaveLength(5)
    expect(doc.kotlin.length).toBeGreaterThan(5)

    const npm = JSON.parse((await both.kit(['deps', 'api', '--json'], { env: env() })).stdout)
    expect(npm.kotlin).toBeUndefined()
    expect(npm.dirs).toHaveLength(1)

    writeFileSync(join(both.dir, '.bun.log'), '')
    const kotlin = JSON.parse((await both.kit(['deps', 'app', '--json'], { env: env() })).stdout)
    expect(kotlin.dirs).toEqual([])
    expect(kotlin.kotlin.length).toBeGreaterThan(5)
    expect(ran()).toEqual([])
  })
})

describe('kit deps wrapper', () => {
  const sha = (file: string) => readFileSync(join(fx.dir, file), 'utf8').match(/kotlin_cli_sha256=(\S+)/)?.[1]
  const wrapper = (args: string[] = []) => fx.kit(['deps', 'wrapper', ...args, '--json'])

  test('writes the dist checksum to kotlin and kotlin.bat, once', async () => {
    writeFileSync(
      join(fx.dir, 'kotlin.bat'),
      '@rem v\r\nset kotlin_cli_version=0.13.0\r\nset kotlin_cli_sha256=abc\r\n',
    )
    const first = await wrapper()
    expect(first.code).toBe(0)
    const doc = JSON.parse(first.stdout) as {
      version: string
      sha256: string
      changed: string[]
      url: string
    }
    expect(doc).toMatchObject({ version: '0.14.1', sha256: DIST_SHA, changed: ['kotlin', 'kotlin.bat'] })
    expect(doc.url).toBe(`http://localhost:${maven.port}/${DIST_PATH}`)
    expect(sha('kotlin')).toBe(DIST_SHA)
    const bat = readFileSync(join(fx.dir, 'kotlin.bat'), 'utf8')
    expect(bat).toBe(`@rem v\r\nset kotlin_cli_version=0.14.1\r\nset kotlin_cli_sha256=${DIST_SHA}\r\n`)

    const second = JSON.parse((await wrapper()).stdout) as { changed: string[] }
    expect(second.changed).toEqual([])
  })

  test('--dry-run downloads nothing', async () => {
    const r = await wrapper(['--dry-run'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toMatchObject({ dryRun: true, changed: [] })
    expect(requests).toEqual([])
    expect(sha('kotlin')).toBe('0'.repeat(64))
  })

  test('a 404 fails, naming the url', async () => {
    const file = join(fx.dir, 'kotlin')
    writeFileSync(file, readFileSync(file, 'utf8').replace('0.14.1', '9.9.9'))
    const r = await wrapper()
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('kotlin-cli-9.9.9-dist.tgz')
  })

  test('a Gradle project is a usage error', async () => {
    const gradle = fixture('app-gradle', [])
    try {
      const r = await gradle.kit(['deps', 'wrapper'])
      expect(r.code).toBe(2)
    } finally {
      gradle.cleanup()
    }
  })

  test('a matching sidecar verifies; an absent one is a note, not a failure', async () => {
    sidecar = 'match'
    const ok = JSON.parse((await wrapper()).stdout) as { verified: boolean }
    expect(ok.verified).toBe(true)
    sidecar = 404
    const none = await wrapper()
    expect(none.code).toBe(0)
    expect(none.stderr).toContain('unverified')
    expect(JSON.parse(none.stdout).verified).toBe(false)
  })

  test('a sidecar mismatch fails and writes nothing', async () => {
    sidecar = 'mismatch'
    const r = await wrapper()
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('Checksum mismatch')
    expect(sha('kotlin')).toBe('0'.repeat(64))
  })

  test('any other sidecar failure fails', async () => {
    sidecar = 500
    const r = await wrapper()
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('HTTP 500')
    expect(sha('kotlin')).toBe('0'.repeat(64))
  })

  test('an http root that is not local is refused before any request', async () => {
    const file = join(fx.dir, 'kotlin')
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace(`http://localhost:${maven.port}/cli`, 'http://example.com/m'),
    )
    const r = await wrapper()
    expect(r.code).toBe(3)
    expect(r.stderr).toContain('over http')
    expect(requests).toEqual([])
  })

  test('a kotlin.bat without the sha line leaves kotlin untouched', async () => {
    writeFileSync(join(fx.dir, 'kotlin.bat'), '@rem none\r\n')
    const r = await wrapper()
    expect(r.code).toBe(3)
    expect(sha('kotlin')).toBe('0'.repeat(64))
  })

  test('a version outside the wrapper charset is refused', async () => {
    const file = join(fx.dir, 'kotlin')
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace('kotlin_cli_version=0.14.1', 'kotlin_cli_version=1/../x'),
    )
    const r = await wrapper()
    expect(r.code).toBe(3)
    expect(r.stderr).toContain('is not a version')
  })
})
