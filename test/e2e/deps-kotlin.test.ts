import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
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

let fx: Fixture
let maven: ReturnType<typeof Bun.serve>
let requests: string[]

beforeEach(() => {
  requests = []
  maven = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname.replace(/^\/|\/maven-metadata\.xml$/g, '')
      requests.push(path)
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
    expect(named.stderr).toContain('lists Kotlin versions; it does not rewrite them yet')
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
