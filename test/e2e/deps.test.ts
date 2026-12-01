import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

/**
 * deps-dirs is a Kotlin toolchain repo with no root package.json: api/, admin/, site/,
 * packages/shared/ and .kit/ each install their own packages. The fake `bun` answers as bun does:
 * `outdated` in a directory without a manifest fails with bun's own message.
 */

const OUTDATED: Record<string, string> = {
  api: '| wrangler (dev) | 4.170.0 | 4.171.0 | 4.171.0 |\n| hono | 4.13.0 | 4.13.0 | 5.0.0 |',
  admin: '| wrangler (dev) | 4.170.0 | 4.171.0 | 4.171.0 |',
  site: '| astro | 6.0.0 | 6.1.0 | 6.1.0 |',
}

let fx: Fixture
let registry: ReturnType<typeof Bun.serve>

beforeEach(() => {
  fx = fixture('deps-dirs', [])
  for (const [dir, rows] of Object.entries(OUTDATED)) writeFileSync(join(fx.dir, dir, '.outdated'), rows)
  fx.script(
    'bun',
    `case "$1" in
  outdated|update|install)
    printf '%s %s\\n' "$(basename "$PWD")" "$*" >> "${fx.dir}/.bun.log"
    if [ ! -f package.json ]; then
      echo 'error: missing package.json, nothing outdated' >&2
      exit 1
    fi
    if [ "$1" = outdated ]; then
      printf '| Package | Current | Update | Latest |\\n|---|---|---|---|\\n'
      [ -f .outdated ] && cat .outdated && echo
    else
      echo "bun $1 out"
    fi
    exit 0 ;;
  *) exec "${process.execPath}" "$@" ;;
esac`,
  )
  registry = Bun.serve({
    port: 0,
    fetch: (req) =>
      Response.json({ version: new URL(req.url).pathname.includes('wrangler') ? '5.0.0' : '9.9.9' }),
  })
})
afterEach(() => {
  fx.cleanup()
  void registry.stop(true)
})

const bunCalls = () =>
  existsSync(join(fx.dir, '.bun.log'))
    ? readFileSync(join(fx.dir, '.bun.log'), 'utf8').split('\n').filter(Boolean)
    : []
const env = () => ({ npm_config_registry: `http://localhost:${registry.port}` })
const pkg = (dir: string) =>
  JSON.parse(readFileSync(join(fx.dir, dir, 'package.json'), 'utf8')) as Record<
    string,
    Record<string, string>
  >
const root = (path: string) => join(fx.dir, path)

describe('deps without a root package.json', () => {
  test('lists every target directory that has a package.json, then .kit', async () => {
    const r = await fx.kit(['deps'])
    expect(r.stderr).not.toContain('missing package.json')
    expect(r.code).toBe(0)
    expect(bunCalls()).toEqual([
      'api outdated --filter *',
      'admin outdated --filter *',
      'site outdated --filter *',
      'shared outdated --filter *',
      '.kit outdated --filter *',
    ])
    // One heading per directory on stderr; bun's tables stay on stdout.
    for (const dir of ['api', 'admin', 'site', 'packages/shared', '.kit']) expect(r.stderr).toContain(dir)
    expect(r.stdout).toContain('wrangler')
  })

  test('--json: one document, rows per directory', async () => {
    const r = await fx.kit(['deps', '--json'])
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.stdout)
    expect(doc.ok).toBe(true)
    expect(doc.dirs.map((d: { dir: string }) => d.dir)).toEqual([
      'api',
      'admin',
      'site',
      'packages/shared',
      '.kit',
    ])
    expect(doc.dirs[0].outdated).toEqual([
      { package: 'wrangler (dev)', current: '4.170.0', update: '4.171.0', latest: '4.171.0' },
      { package: 'hono', current: '4.13.0', update: '4.13.0', latest: '5.0.0' },
    ])
    expect(doc.dirs[3].outdated).toEqual([])
  })

  test('a target name narrows the run; the kit install dir is `kit`', async () => {
    expect((await fx.kit(['deps', 'api', 'kit'])).code).toBe(0)
    expect(bunCalls()).toEqual(['api outdated --filter *', '.kit outdated --filter *'])
  })

  test('--dry-run runs nothing and names the directories', async () => {
    const r = await fx.kit(['deps', '--dry-run', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({
      dryRun: true,
      cmd: ['bun', 'outdated', '--filter', '*'],
      dirs: ['api', 'admin', 'site', 'packages/shared', '.kit'],
    })
    expect(bunCalls()).toEqual([])
  })

  test('update: each directory with something in range, and no other', async () => {
    const r = await fx.kit(['deps', 'update', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({
      dryRun: false,
      ok: true,
      dirs: [
        { dir: 'api', ok: true, packages: ['wrangler'] },
        { dir: 'admin', ok: true, packages: ['wrangler'] },
        { dir: 'site', ok: true, packages: ['astro'] },
        { dir: 'packages/shared', ok: true, packages: [] },
        { dir: '.kit', ok: true, packages: [] },
      ],
    })
    expect(bunCalls().filter((c) => !c.includes('outdated'))).toEqual([
      'api update',
      'api update wrangler',
      'api install',
      'admin update',
      'admin update wrangler',
      'admin install',
      'site update',
      'site update astro',
      'site install',
    ])
  })

  test('update <target> --dry-run plans that directory only', async () => {
    const r = await fx.kit(['deps', 'update', 'site', '--dry-run', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({
      dryRun: true,
      ok: true,
      dirs: [
        {
          dir: 'site',
          ok: true,
          packages: ['astro'],
          cmds: [
            ['bun', 'update'],
            ['bun', 'update', 'astro'],
            ['bun', 'install'],
          ],
        },
      ],
    })
    expect(bunCalls()).toEqual(['site outdated --filter *'])
  })

  test('latest: rewrites the range in every directory that declares it, installs there only', async () => {
    const r = await fx.kit(['deps', 'latest', 'wrangler', '-y'], { env: env() })
    expect(r.stderr).not.toContain('ENOENT')
    expect(r.code).toBe(0)
    expect(pkg('api').devDependencies!.wrangler).toBe('^5.0.0')
    expect(pkg('admin').devDependencies!.wrangler).toBe('^5.0.0')
    expect(bunCalls()).toEqual(['api install', 'admin install'])
    expect(r.stderr).toContain('api/package.json devDependencies')
  })

  test('latest <pkg> <target>: one directory', async () => {
    const r = await fx.kit(['deps', 'latest', 'wrangler', 'api', '--json'], { env: env() })
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({
      dryRun: false,
      ok: true,
      edits: [
        {
          path: 'api/package.json',
          name: 'wrangler',
          change: { field: 'devDependencies', from: '^4.170.0', to: '^5.0.0' },
        },
      ],
      restored: [],
      dirs: ['api'],
    })
    expect(pkg('admin').devDependencies!.wrangler).toBe('^4.170.0')
    expect(bunCalls()).toEqual(['api install'])
  })

  test('latest --dry-run writes nothing', async () => {
    const before = readFileSync(root('api/package.json'), 'utf8')
    const r = await fx.kit(['deps', 'latest', 'wrangler', 'zod', '--dry-run', '--json'], { env: env() })
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.stdout)
    expect(doc.dryRun).toBe(true)
    expect(doc.edits.map((e: { path: string }) => e.path)).toEqual([
      'api/package.json',
      'admin/package.json',
      'packages/shared/package.json',
    ])
    expect(readFileSync(root('api/package.json'), 'utf8')).toBe(before)
    expect(bunCalls()).toEqual([])
  })

  test('usage errors exit 2: an undeclared package, one outside the named target, an unknown name', async () => {
    const nowhere = await fx.kit(['deps', 'latest', 'left-pad'], { env: env() })
    expect(nowhere.code).toBe(2)
    expect(nowhere.stderr).toContain('left-pad')
    expect((await fx.kit(['deps', 'latest', 'astro', 'api'], { env: env() })).code).toBe(2)
    const bogus = await fx.kit(['deps', 'bogus'])
    expect(bogus.code).toBe(2)
    expect(bogus.stderr).toContain('api, admin, site, shared, kit')
    // A target with no package.json is not a directory deps can run in.
    expect((await fx.kit(['deps', 'docs'])).code).toBe(2)
    expect(bunCalls()).toEqual([])
  })

  test('a root package.json keeps the workspace run: one `bun outdated` at the root', async () => {
    writeFileSync(root('package.json'), '{ "name": "ws", "workspaces": ["api"] }\n')
    const dry = await fx.kit(['deps', '--dry-run', '--json'])
    expect(JSON.parse(dry.stdout)).toEqual({ dryRun: true, cmd: ['bun', 'outdated', '--filter', '*'] })
    expect((await fx.kit(['deps'])).code).toBe(0)
    expect(bunCalls()).toEqual([`${fx.dir.split('/').pop()} outdated --filter *`])
    // Target names are not read there: the first word is the subcommand, as before.
    expect((await fx.kit(['deps', 'api'])).code).toBe(2)
  })
})
