import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

const BINS = ['prep', 'biome', 'tsc', 'fake-gradlew', 'vitest', 'vite', 'astro', 'wrangler']
let fx: Fixture

const config = (edit: (src: string) => string) => {
  const file = join(fx.dir, 'kit.config.ts')
  writeFileSync(file, edit(readFileSync(file, 'utf8')))
}
const summary = () => fx.calls().map((c) => `${c.cwd} ${c.bin} ${c.argv.join(' ')}`.trim())

/** The root has packages to install and no node_modules; a fake `bun` records `install` and runs the rest. */
function uninstalled() {
  writeFileSync(join(fx.dir, 'package.json'), JSON.stringify({ dependencies: { left: '1' } }))
  rmSync(join(fx.dir, 'node_modules'), { recursive: true, force: true })
  fx.script(
    'bun',
    `if [ "$1" = install ]; then echo "$*" >> "${fx.dir}/.installs"; exit "$(cat "${fx.dir}/.install-code" 2>/dev/null || echo 0)"; fi
exec ${process.execPath} "$@"`,
  )
}
const installs = () =>
  existsSync(join(fx.dir, '.installs'))
    ? readFileSync(join(fx.dir, '.installs'), 'utf8').trim().split('\n')
    : []

beforeEach(() => {
  fx = fixture('bun-workers', BINS)
})
afterEach(() => fx.cleanup())

describe('a failing before step or install stops the run', () => {
  test('before: the targets behind it do not run, exit 1', async () => {
    config((s) =>
      s.replace(
        "build: 'bun run build' }",
        "build: 'bun run build', lint: { run: 'biome api', before: ['lint nope'] } }",
      ),
    )
    const r = await fx.kit(['lint', 'api', 'client'])
    expect(r.code).toBe(1)
    expect(summary()).toEqual([])
    expect(r.stderr).toContain('lint failed')
  })

  test('install: nothing else runs', async () => {
    uninstalled()
    writeFileSync(join(fx.dir, '.install-code'), '3')
    const r = await fx.kit(['lint', 'client', 'api'])
    expect(r.code).toBe(1)
    expect(installs()).toEqual(['install --frozen-lockfile'])
    expect(summary()).toEqual([])
  })
})

describe('--staged', () => {
  test('a package-script default does not run over the whole target; an explicit value does', async () => {
    writeFileSync(
      join(fx.dir, 'apps/web/package.json'),
      JSON.stringify({ scripts: { format: 'astro format-all' } }),
    )
    config((s) =>
      s.replace(
        "envs: ['staging'], lint: 'astro check' }",
        "envs: ['staging'], lint: 'astro check' }, site: { kind: 'astro', dir: 'apps/web', format: 'astro fmt' }",
      ),
    )
    Bun.spawnSync(['git', 'init', '-q'], { cwd: fx.dir })
    Bun.spawnSync(['git', 'add', '-A'], { cwd: fx.dir })
    const r = await fx.kit(['format', '--staged', '--dry-run'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('astro fmt')
    expect(r.stderr).not.toContain('run format')
  })
})

describe('--release with a build override', () => {
  test('warns once per target that the override is not run', async () => {
    config((s) =>
      s.replace(
        "test: [':shared:test'",
        "build: ['bun run codegen', ':android:bundleProdRelease'], test: [':shared:test'",
      ),
    )
    const r = await fx.kit(['build', 'client', '--release', '--dry-run'])
    expect(r.code).toBe(0)
    const warns = r.stderr.split('\n').filter((l) => l.includes('--release runs'))
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain(
      'client: --release runs gradle :android:bundleRelease, not targets.client.build',
    )
  })
  test('a debug-only build override is skipped without a warning', async () => {
    config((s) =>
      s.replace("test: [':shared:test'", "build: ':android:assembleDebug', test: [':shared:test'"),
    )
    const r = await fx.kit(['build', 'client', '--release', '--dry-run'])
    expect(r.code).toBe(0)
    expect(r.stderr).not.toContain('--release runs')
    expect(r.stderr).toContain(':android:bundleRelease')
  })
})

describe('kit deploy installs', () => {
  test('installs when node_modules is missing, frozen under CI', async () => {
    uninstalled()
    const r = await fx.kit(['deploy', 'web', '--env', 'staging'])
    expect(r.code).toBe(0)
    expect(installs()).toEqual(['install --frozen-lockfile'])
    expect(summary()).toEqual(['./apps/web astro deploy staging'])
  })

  test('outside CI the install is plain', async () => {
    uninstalled()
    const r = await fx.kit(['deploy', 'web', '--env', 'staging'], { env: { CI: '' } })
    expect(r.code).toBe(0)
    expect(installs()).toEqual(['install'])
  })

  test('not on a validation failure: an unknown env, or no deploy command', async () => {
    uninstalled()
    expect((await fx.kit(['deploy', 'web', '--env', 'prod'])).code).toBe(2)
    expect((await fx.kit(['deploy', 'client'])).code).toBe(2)
    expect(installs()).toEqual([])
  })
})
