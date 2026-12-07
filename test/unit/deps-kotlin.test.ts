import { afterEach, describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import {
  collectCatalog,
  collectKotlinDeps,
  collectModuleYaml,
  collectWrapper,
  expandGlob,
  type KotlinDep,
  resolveKotlinDeps,
  setWrapperChecksum,
  wrapperDistUrl,
  wrapperDownloadRoot,
  yamlList,
} from '../../src/lib/deps/kotlin'
import { KitError } from '../../src/lib/errors'
import {
  compareVersions,
  defaultRepos,
  metadataUrl,
  parseMavenMetadata,
  parseVersion,
  pickVersions,
} from '../../src/lib/deps/maven'

const FIXTURE = resolve(import.meta.dir, '../fixtures/deps-toolchain')
const ROOT = resolve(import.meta.dir, '../fixtures')
const REL = 'deps-toolchain'
const read = (p: string) => Bun.file(`${FIXTURE}/${p}`).text()
const dep = (name: string, current: string, extra: Partial<KotlinDep> = {}): KotlinDep => ({
  name,
  current,
  file: 'f',
  where: 'w',
  ...extra,
})

describe('parseVersion', () => {
  test('numeric core and qualifiers', () => {
    expect(parseVersion('1.2.3')).toMatchObject({ core: [1, 2, 3], line: '' })
    expect(parseVersion('1.2.3')?.pre).toBeUndefined()
    expect(parseVersion('33.4.0-jre')).toMatchObject({ core: [33, 4, 0], line: '-jre' })
    expect(parseVersion('latest')).toBeUndefined()
  })

  test.each([
    ['2.0.0-Beta2', 'beta', 2],
    ['1.0.0-RC.1', 'rc', 1],
    ['1.0.0-alpha05', 'alpha', 5],
    ['2.1.0-dev-1234', 'dev', 1234],
    ['1.0.0-M3', 'm', 3],
    ['1.0.0-eap-23', 'eap', 23],
    ['1.0.0-CR1', 'cr', 1],
    ['1.0.0-canary01', 'canary', 1],
    ['1.0.0-preview', 'preview', 0],
    ['1.0.0-pre.2', 'pre', 2],
  ])('%s is a prerelease', (v, kind, num) => {
    expect(parseVersion(v)?.pre).toMatchObject({ kind, num })
    expect(parseVersion(v)?.line).toBe('')
  })

  test('other qualifiers are the line, a prerelease on a line keeps the line', () => {
    expect(parseVersion('0.8.0-0.6.x-compat')?.line).toBe('-0.6.x-compat')
    expect(parseVersion('0.8.0-0.6.x-compat')?.pre).toBeUndefined()
    expect(parseVersion('0.9.0-RC-0.6.x-compat')).toMatchObject({
      line: '-0.6.x-compat',
      pre: { kind: 'rc', num: 0 },
    })
    expect(parseVersion('1.9.0-android')).toMatchObject({ line: '-android' })
    expect(parseVersion('1.0-jre-rc1')?.line).toBe('-jre')
    expect(parseVersion('1.0.0-example.1')?.pre).toBeUndefined()
    // m only counts with digits; `mx` is a line, not milestone
    expect(parseVersion('1.0.0-mx')?.line).toBe('-mx')
    expect(parseVersion('1.0.0-mx')?.pre).toBeUndefined()
  })

  test('snapshot is flagged', () => {
    expect(parseVersion('1.0.0-SNAPSHOT')?.snapshot).toBe(true)
    expect(parseVersion('1.0.0-RC1')?.snapshot).toBe(false)
  })
})

describe('compareVersions', () => {
  const sorted = (vs: string[]) => [...vs].sort(compareVersions)

  test('core segment by segment, numerically', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBeGreaterThan(0)
    expect(compareVersions('2.0', '2.0.0')).toBe(0)
    expect(compareVersions('2.0.1', '2.0')).toBeGreaterThan(0)
  })

  test('a release is above any prerelease of the same core, but below the next core', () => {
    expect(compareVersions('1.0.0', '1.0.0-RC3')).toBeGreaterThan(0)
    expect(compareVersions('1.0.1-alpha01', '1.0.0')).toBeGreaterThan(0)
  })

  test('alpha < beta < m < rc, then by number', () => {
    expect(sorted(['1.0-rc1', '1.0-m2', '1.0-beta1', '1.0-alpha9', '1.0-dev-5'])).toEqual([
      '1.0-dev-5',
      '1.0-alpha9',
      '1.0-beta1',
      '1.0-m2',
      '1.0-rc1',
    ])
    expect(compareVersions('1.0-RC2', '1.0-rc10')).toBeLessThan(0)
    expect(compareVersions('1.0-alpha05', '1.0-alpha5')).toBe(0)
  })
})

describe('pickVersions', () => {
  test('stable and prerelease on a plain line; prerelease only when newer than stable', () => {
    const all = ['1.0.0', '1.1.0', '1.2.0-rc1', '1.1.1-beta1', '1.2.0-alpha1']
    expect(pickVersions('1.0.0', all)).toEqual({
      stable: '1.1.0',
      prerelease: '1.2.0-rc1',
      outdated: true,
    })
    // 1.2.0 is out: the rc is no longer newer
    expect(pickVersions('1.1.0', [...all, '1.2.0'])).toEqual({
      stable: '1.2.0',
      prerelease: undefined,
      outdated: true,
    })
  })

  test('up to date', () => {
    expect(pickVersions('1.1.0', ['1.0.0', '1.1.0'])).toEqual({
      stable: '1.1.0',
      prerelease: undefined,
      outdated: false,
    })
  })

  test('a -0.6.x-compat current only sees its own line, and plain current never sees it', () => {
    const all = [
      '0.8.0',
      '0.9.0',
      '0.8.0-0.6.x-compat',
      '0.9.0-0.6.x-compat',
      '0.10.0-RC-0.6.x-compat',
      '1.0.0-RC1',
    ]
    expect(pickVersions('0.8.0-0.6.x-compat', all)).toEqual({
      stable: '0.9.0-0.6.x-compat',
      prerelease: '0.10.0-RC-0.6.x-compat',
      outdated: true,
    })
    expect(pickVersions('0.8.0', all)).toEqual({ stable: '0.9.0', prerelease: '1.0.0-RC1', outdated: true })
  })

  test('-jre line', () => {
    expect(pickVersions('33.4.0-jre', ['33.4.0-jre', '33.5.0-android', '33.5.0-jre'])?.stable).toBe(
      '33.5.0-jre',
    )
  })

  test('current is a prerelease: stable is the newest stable on the line, never a prerelease', () => {
    // newer stable exists
    expect(pickVersions('2.0.0-RC1', ['1.9.0', '2.0.0-RC1', '2.0.0-RC2', '2.0.0'])).toEqual({
      stable: '2.0.0',
      prerelease: undefined,
      outdated: true,
    })
    // only older stable: not outdated, stable is older than current
    expect(pickVersions('2.0.0-RC1', ['1.9.0', '2.0.0-RC1', '2.0.0-RC2'])).toEqual({
      stable: '1.9.0',
      prerelease: '2.0.0-RC2',
      outdated: false,
    })
    // no stable at all
    expect(pickVersions('2.0.0-beta1', ['2.0.0-beta1', '2.0.0-beta2'])).toEqual({
      stable: undefined,
      prerelease: '2.0.0-beta2',
      outdated: false,
    })
  })

  test('snapshots are never offered, even as a prerelease', () => {
    expect(pickVersions('1.0.0', ['1.0.0', '1.1.0-SNAPSHOT'])).toEqual({
      stable: '1.0.0',
      prerelease: undefined,
      outdated: false,
    })
  })

  // Decision: unparseable published versions are ignored; an unparseable current is undefined (an error row).
  test('unparseable versions', () => {
    expect(pickVersions('1.0.0', ['latest', 'r05', '1.0.1'])?.stable).toBe('1.0.1')
    expect(pickVersions('latest', ['1.0.0'])).toBeUndefined()
  })

  // Decision: when nothing on the line is published at all, stable is undefined and outdated false.
  test('nothing published on the line', () => {
    expect(pickVersions('1.0.0-jre', ['2.0.0'])).toEqual({
      stable: undefined,
      prerelease: undefined,
      outdated: false,
    })
  })
})

describe('parseMavenMetadata', () => {
  test('reads every version, in order, without duplicates', () => {
    const xml = `<?xml version="1.0"?>
<metadata><groupId>g</groupId><artifactId>a</artifactId>
  <versioning><latest>2.0</latest><release>2.0</release>
    <versions>
      <version>1.0</version>
      <version> 1.1-RC1 </version>
      <version>2.0</version>
      <version>2.0</version>
    </versions>
  </versioning></metadata>`
    expect(parseMavenMetadata(xml)).toEqual(['1.0', '1.1-RC1', '2.0'])
    expect(parseMavenMetadata('<metadata/>')).toEqual([])
  })

  test('metadata url', () => {
    expect(metadataUrl('https://r.test/maven/', 'org.jetbrains.kotlinx:kotlinx-datetime')).toBe(
      'https://r.test/maven/org/jetbrains/kotlinx/kotlinx-datetime/maven-metadata.xml',
    )
  })

  test('Google first for Android groups', () => {
    expect(defaultRepos('androidx.room3:room3-runtime')[0]).toContain('dl.google.com')
    expect(defaultRepos('com.android.tools:desugar')[0]).toContain('dl.google.com')
    expect(defaultRepos('com.google.android.play:review')[0]).toContain('dl.google.com')
    expect(defaultRepos('com.google.guava:guava')[0]).toContain('repo1.maven.org')
  })
})

describe('collectCatalog', () => {
  const rows = collectCatalog(`${'\n'}${''}`, 'x')

  test('empty catalog', () => expect(rows).toEqual([]))

  test('libraries, shared refs and plugins from the fixture', async () => {
    const got = collectCatalog(await read('libs.versions.toml'), 'libs.versions.toml')
    const f = 'libs.versions.toml'
    expect(got).toEqual([
      { name: 'androidx.room3:room3-runtime', current: '3.0.3', file: f, where: 'versions.room' },
      { name: 'androidx.sqlite:sqlite-bundled', current: '2.7.1', file: f, where: 'versions.sqlite' },
      {
        name: 'org.jetbrains.kotlinx:kotlinx-datetime',
        current: '0.8.0-0.6.x-compat',
        file: f,
        where: 'versions.kotlinx-datetime',
      },
      { name: 'co.touchlab:kermit', current: '2.2.0', file: f, where: 'libraries.kermit' },
      { name: 'dev.example.kodio:core', current: '0.2.0-example.1', file: f, where: 'libraries.kodio-core' },
      { name: 'com.google.guava:guava', current: '33.4.0-jre', file: f, where: 'libraries.guava' },
      {
        name: 'com.google.devtools.ksp:com.google.devtools.ksp.gradle.plugin',
        current: '2.3.0',
        file: f,
        where: 'versions.ksp',
      },
      {
        name: 'org.jetbrains.kotlin.plugin.serialization:org.jetbrains.kotlin.plugin.serialization.gradle.plugin',
        current: '2.4.21',
        file: f,
        where: 'plugins.serialization',
      },
      {
        name: 'dev.example.shorthand:dev.example.shorthand.gradle.plugin',
        current: '1.2.3',
        file: f,
        where: 'plugins.shorthand',
      },
    ])
  })

  test('unreferenced versions and BOM entries are not dependencies', async () => {
    const names = collectCatalog(await read('libs.versions.toml'), 'f').map((d) => d.where)
    expect(names).not.toContain('versions.app-android-version')
    expect(names).not.toContain('versions.unused')
    expect(names).not.toContain('libraries.okio-bom')
  })

  test('rich versions', () => {
    const got = collectCatalog(
      `[libraries]\na = { module = "g:a", version = { strictly = "[1.0,2.0)", prefer = "1.5" } }`,
      'f',
    )
    // Decision: strictly wins over prefer even though it is a range (the resolver then reports it unreadable).
    expect(got[0]?.current).toBe('[1.0,2.0)')
  })
})

describe('collectModuleYaml', () => {
  test('settings keys, also in qualified blocks', async () => {
    const got = collectModuleYaml(await read('app/module.yaml'), 'app/module.yaml').filter(
      (d) => d.where.startsWith('settings') || d.where.startsWith('test-settings'),
    )
    expect(got.map((d) => [d.name, d.current, d.where])).toEqual([
      ['org.jetbrains.kotlin:kotlin-stdlib', '2.4.20', 'settings@android.kotlin.version'],
      ['org.jetbrains.compose.runtime:runtime', '1.12.0', 'settings@android.compose.version'],
      ['io.ktor:ktor-client-core', '3.6.2', 'test-settings.ktor.version'],
    ])
  })

  test('a flag-only compose and the serialization version', async () => {
    const got = collectModuleYaml(await read('libs/core/module.yaml'), 'm')
    expect(
      got.filter((d) => d.where.startsWith('settings')).map((d) => [d.name, d.current, d.where]),
    ).toEqual([
      ['io.ktor:ktor-client-core', '3.6.2', 'settings.ktor.version'],
      ['org.jetbrains.kotlinx:kotlinx-serialization-core', '1.13.0', 'settings.kotlin.serialization.version'],
    ])
  })

  test('raw coordinates: lists, flow lists, compiler plugins, ksp; not references or swiftPackage', async () => {
    const app = collectModuleYaml(await read('app/module.yaml'), 'a').filter((d) => d.where.includes(':'))
    expect(app.map((d) => d.where)).toEqual([
      'org.jetbrains.kotlinx:kotlinx-coroutines-core:1.11.0',
      'org.jetbrains.skiko:skiko:0.9.4',
      'org.jetbrains.kotlin:kotlin-test:2.4.21',
    ])
    const core = collectModuleYaml(await read('libs/core/module.yaml'), 'c').filter((d) =>
      d.where.includes(':'),
    )
    expect(core.map((d) => d.where)).toEqual([
      'io.ktor:ktor-client-core:3.6.2',
      'org.example:flow:1.0',
      'dev.example.metro:compiler:1.6.0',
      'androidx.room3:room3-compiler:3.0.3',
    ])
    expect(core[0]).toMatchObject({ name: 'io.ktor:ktor-client-core', current: '3.6.2' })
  })

  test('the same coordinate twice in one file is one row', async () => {
    expect(collectModuleYaml(await read('libs/ui/module.yaml'), 'u')).toHaveLength(1)
  })

  test('ignores comments and URLs', () => {
    expect(
      collectModuleYaml('dependencies:\n  - $libs.a.b\n  # x:y:1.0\n  - //m\n  - url: https://h:80:1.0', 'f'),
    ).toEqual([])
  })
})

describe('project layout helpers', () => {
  test('yamlList: block and flow', () => {
    expect(yamlList('modules:\n  - a   # c\n  - "b/*"\n\nother: 1', 'modules')).toEqual(['a', 'b/*'])
    expect(yamlList('modules: [a, "b"]', 'modules')).toEqual(['a', 'b'])
    expect(yamlList('x: 1', 'modules')).toEqual([])
  })

  test('expandGlob', () => {
    const rel = (ds: string[]) => ds.map((d) => d.slice(FIXTURE.length + 1))
    expect(rel(expandGlob(FIXTURE, 'libs/*'))).toEqual(['libs/core', 'libs/ui'])
    expect(rel(expandGlob(FIXTURE, './app'))).toEqual(['app'])
    expect(rel(expandGlob(FIXTURE, '**/ui'))).toEqual(['libs/ui'])
    expect(expandGlob(FIXTURE, 'nope/*')).toEqual([])
  })
})

describe('wrapper', () => {
  test('version and download root', async () => {
    const text = await read('kotlin')
    expect(wrapperDownloadRoot(text)).toBe('https://packages.example.test/maven/p/toolchain')
    expect(collectWrapper(text, 'kotlin')).toEqual([
      {
        name: 'org.jetbrains.kotlin:kotlin-cli',
        current: '0.14.1',
        file: 'kotlin',
        where: 'kotlin_cli_version',
        repos: ['https://packages.example.test/maven/p/toolchain'],
      },
    ])
  })

  test('no download root: default repos; no version: nothing', () => {
    const [d] = collectWrapper('kotlin_cli_version=0.1.0\n', 'kotlin')
    expect(d).toBeDefined()
    expect(d!.repos).toBeUndefined()
    expect(collectWrapper('echo hi', 'kotlin')).toEqual([])
  })
})

describe('collectKotlinDeps', () => {
  const got = collectKotlinDeps(ROOT, FIXTURE)
  const rows = got.map((d) => `${d.file} ${d.where} ${d.name}@${d.current}`)

  test('catalog, modules, templates and wrapper, repo-relative', () => {
    expect(rows).toContain(`${REL}/libs.versions.toml versions.room androidx.room3:room3-runtime@3.0.3`)
    expect(rows).toContain(
      `${REL}/app/module.yaml settings@android.kotlin.version org.jetbrains.kotlin:kotlin-stdlib@2.4.20`,
    )
    expect(rows).toContain(
      `${REL}/templates/common.module-template.yaml settings.kotlin.version org.jetbrains.kotlin:kotlin-stdlib@2.4.21`,
    )
    expect(rows).toContain(`${REL}/kotlin kotlin_cli_version org.jetbrains.kotlin:kotlin-cli@0.14.1`)
  })

  test('a template applied by several modules is read once; the same value in two files is two rows', () => {
    expect(
      got.filter((d) => d.file.endsWith('common.module-template.yaml') && d.name.endsWith('kotlin-stdlib')),
    ).toHaveLength(1)
    const ktor = got.filter((d) => d.name === 'io.ktor:ktor-client-core')
    expect(ktor.map((d) => d.file)).toEqual([
      `${REL}/app/module.yaml`,
      `${REL}/libs/core/module.yaml`,
      `${REL}/libs/core/module.yaml`,
    ])
    expect(got.filter((d) => d.name === 'co.touchlab:kermit').map((d) => d.file)).toEqual([
      `${REL}/libs.versions.toml`,
      `${REL}/libs/ui/module.yaml`,
    ])
  })

  test('modules missing on disk and missing templates are skipped; no module list: root module.yaml', () => {
    expect(rows.some((r) => r.includes('tools/missing'))).toBe(false)
    expect(collectKotlinDeps(ROOT, resolve(FIXTURE, 'libs/ui')).map((d) => d.name)).toEqual([
      'co.touchlab:kermit',
    ])
  })
})

describe('resolveKotlinDeps', () => {
  afterEach(() => {
    delete process.env.KIT_MAVEN_REPOS
  })

  const metadata = (...versions: string[]) =>
    `<metadata><versioning><versions>${versions.map((v) => `<version>${v}</version>`).join('')}</versions></versioning></metadata>`

  /** Fake repos: url prefix -> artifact path -> versions. Records every requested url. */
  function fakeFetch(repos: Record<string, Record<string, string[] | number>>) {
    const calls: string[] = []
    const fn = (async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      for (const [base, artifacts] of Object.entries(repos)) {
        if (!url.startsWith(`${base}/`)) continue
        const hit = artifacts[url.slice(base.length + 1).replace('/maven-metadata.xml', '')]
        if (Array.isArray(hit)) return new Response(metadata(...hit))
        return new Response('', { status: hit ?? 404 })
      }
      return new Response('', { status: 404 })
    }) as unknown as typeof fetch
    return { fn, calls }
  }

  const CENTRAL = 'https://repo1.maven.org/maven2'
  const GOOGLE = 'https://dl.google.com/dl/android/maven2'

  test('resolves rows, Google first for androidx, Central first otherwise, 404 falls through', async () => {
    const { fn, calls } = fakeFetch({
      [CENTRAL]: { 'co/touchlab/kermit': ['2.2.0', '2.3.0', '2.4.0-RC1'] },
      [GOOGLE]: { 'androidx/room3/room3-runtime': ['3.0.3', '3.1.0'] },
    })
    const rows = await resolveKotlinDeps(
      [dep('androidx.room3:room3-runtime', '3.0.3'), dep('co.touchlab:kermit', '2.2.0')],
      { fetch: fn },
    )
    expect(rows[0]).toMatchObject({ stable: '3.1.0', outdated: true })
    expect(rows[0]!.error).toBeUndefined()
    expect(rows[1]).toMatchObject({ stable: '2.3.0', prerelease: '2.4.0-RC1', outdated: true })
    expect(calls).toEqual([
      `${GOOGLE}/androidx/room3/room3-runtime/maven-metadata.xml`,
      `${CENTRAL}/co/touchlab/kermit/maven-metadata.xml`,
    ])

    // the other direction: an androidx artifact only on Central falls through Google's 404
    const second = fakeFetch({ [CENTRAL]: { 'androidx/odd/odd': ['1.0.0', '1.1.0'] } })
    const [odd] = await resolveKotlinDeps([dep('androidx.odd:odd', '1.0.0')], { fetch: second.fn })
    expect(odd!.stable).toBe('1.1.0')
    expect(second.calls).toHaveLength(2)
  })

  test('a failing lookup sets error on its rows, never throws, and the run carries on', async () => {
    const { fn } = fakeFetch({
      [CENTRAL]: { 'a/a': 500, 'b/b': ['1.0.0', '1.1.0'] },
      [GOOGLE]: {},
    })
    const rows = await resolveKotlinDeps([dep('a:a', '1.0.0'), dep('b:b', '1.0.0'), dep('c:c', '1.0.0')], {
      fetch: fn,
    })
    expect(rows[0]!.error).toContain('HTTP 500')
    expect(rows[0]!.outdated).toBe(false)
    expect(rows[0]!.stable).toBeUndefined()
    expect(rows[1]).toMatchObject({ stable: '1.1.0', outdated: true })
    expect(rows[2]!.error).toBe('not found in any repository')

    const boom = (async () => {
      throw new Error('network down')
    }) as unknown as typeof fetch
    const [r] = await resolveKotlinDeps([dep('a:a', '1.0.0')], { fetch: boom })
    expect(r!.error).toContain('network down')
  })

  test('an unreadable current version is an error row', async () => {
    const { fn } = fakeFetch({ [CENTRAL]: { 'a/a': ['1.0'] } })
    const [r] = await resolveKotlinDeps([dep('a:a', 'latest')], { fetch: fn })
    expect(r!.error).toContain('latest')
  })

  test("a dep's own repos win, and are the only ones tried", async () => {
    const own = 'https://packages.example.test/maven/p/toolchain'
    const { fn, calls } = fakeFetch({
      [own]: { 'org/jetbrains/kotlin/kotlin-cli': ['0.14.1', '0.15.0', '0.16.0-dev-9'] },
    })
    process.env.KIT_MAVEN_REPOS = 'https://mirror.test/m2'
    const [r] = await resolveKotlinDeps(
      [dep('org.jetbrains.kotlin:kotlin-cli', '0.14.1', { repos: [own] })],
      { fetch: fn },
    )
    expect(r).toMatchObject({ stable: '0.15.0', prerelease: '0.16.0-dev-9', outdated: true })
    expect(calls).toEqual([`${own}/org/jetbrains/kotlin/kotlin-cli/maven-metadata.xml`])
  })

  test('KIT_MAVEN_REPOS replaces the defaults, in the given order', async () => {
    process.env.KIT_MAVEN_REPOS = 'https://one.test/m2, https://two.test/m2/'
    const { fn, calls } = fakeFetch({ 'https://two.test/m2': { 'x/y': ['1.0', '2.0'] } })
    const [r] = await resolveKotlinDeps([dep('x:y', '1.0'), dep('androidx.x:y', '1.0')], { fetch: fn })
    expect(r!.stable).toBe('2.0')
    expect(calls.filter((c) => c.includes('m2/x/y/'))).toEqual([
      'https://one.test/m2/x/y/maven-metadata.xml',
      'https://two.test/m2/x/y/maven-metadata.xml',
    ])
    expect(calls.some((c) => c.includes('maven.org') || c.includes('google'))).toBe(false)
  })

  test('opts.repos beats the environment', async () => {
    process.env.KIT_MAVEN_REPOS = 'https://env.test/m2'
    const { fn, calls } = fakeFetch({})
    await resolveKotlinDeps([dep('x:y', '1.0')], { fetch: fn, repos: ['https://opt.test/m2'] })
    expect(calls).toEqual(['https://opt.test/m2/x/y/maven-metadata.xml'])
  })

  test('lookups are shared per name and repos', async () => {
    const { fn, calls } = fakeFetch({ [CENTRAL]: { 'x/y': ['1.0', '1.1', '2.0'] } })
    const rows = await resolveKotlinDeps(
      [
        dep('x:y', '1.0', { file: 'a' }),
        dep('x:y', '1.1', { file: 'b' }),
        dep('x:y', '2.0', { repos: [CENTRAL] }),
      ],
      { fetch: fn },
    )
    expect(rows.map((r) => r.outdated)).toEqual([true, true, false])
    expect(calls).toHaveLength(2) // default repos once, [CENTRAL] once
  })

  test('at most 8 lookups run at once', async () => {
    let active = 0
    let peak = 0
    const fn = (async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 5))
      active--
      return new Response(metadata('1.0'))
    }) as unknown as typeof fetch
    const deps = Array.from({ length: 30 }, (_, i) => dep(`g:a${i}`, '1.0'))
    const rows = await resolveKotlinDeps(deps, { fetch: fn })
    expect(rows).toHaveLength(30)
    expect(peak).toBeLessThanOrEqual(8)
    expect(peak).toBeGreaterThan(1)
  })

  test('requests carry a timeout signal', async () => {
    let signal: AbortSignal | null | undefined
    const fn = (async (_u: unknown, init?: RequestInit) => {
      signal = init?.signal
      return new Response(metadata('1.0'))
    }) as unknown as typeof fetch
    await resolveKotlinDeps([dep('x:y', '1.0')], { fetch: fn })
    expect(signal).toBeInstanceOf(AbortSignal)
  })
})

describe('wrapper checksum', () => {
  const sh =
    'kotlin_cli_version=0.14.1\nkotlin_cli_sha256=old\nKOTLIN_CLI_DOWNLOAD_ROOT="${KOTLIN_CLI_DOWNLOAD_ROOT:-https://r.test/m/}"\n'
  const NEW = 'a'.repeat(64)
  const tail = 'org/jetbrains/kotlin/kotlin-cli/0.14.1/kotlin-cli-0.14.1-dist.tgz'

  test('the shell script gets its sha line rewritten', () => {
    expect(setWrapperChecksum(sh, NEW, '0.14.1', false)).toBe(sh.replace('old', NEW))
  })

  test('kotlin.bat gets sha and version, CRLF kept', () => {
    const bat = '@rem x\r\nset kotlin_cli_version=0.13.0\r\nset kotlin_cli_sha256=old\r\nset other=1\r\n'
    expect(setWrapperChecksum(bat, NEW, '0.14.1', true)).toBe(
      `@rem x\r\nset kotlin_cli_version=0.14.1\r\nset kotlin_cli_sha256=${NEW}\r\nset other=1\r\n`,
    )
  })

  test('a wrapper without the sha line is an error', () => {
    expect(() => setWrapperChecksum('kotlin_cli_version=0.14.1\n', NEW, '0.14.1', false)).toThrow(KitError)
    expect(() => setWrapperChecksum('set kotlin_cli_version=1\r\n', NEW, '1', true)).toThrow(KitError)
  })

  test('the dist url: the env root beats the wrapper default', () => {
    expect(wrapperDistUrl(sh, {})).toBe(`https://r.test/m/${tail}`)
    expect(wrapperDistUrl(sh, { KOTLIN_CLI_DOWNLOAD_ROOT: 'http://x/y/' })).toBe(`http://x/y/${tail}`)
    expect(wrapperDistUrl('echo hi', {})).toBeUndefined()
  })
})
