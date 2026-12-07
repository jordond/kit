import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

const BINS = ['prep', 'fake-gradlew', 'astro', 'wrangler', 'serve']
let fx: Fixture

beforeEach(() => {
  fx = fixture('bun-workers', BINS)
})
afterEach(() => fx.cleanup())

const summary = () =>
  fx
    .calls()
    .map((c) => `${c.cwd} ${c.bin} ${c.argv.join(' ')}`.trim())
    .sort()

const editConfig = (from: string, to: string) => {
  const cfg = join(fx.dir, 'kit.config.ts')
  writeFileSync(cfg, readFileSync(cfg, 'utf8').replace(from, to))
}

describe('dev', () => {
  test('bare: every target with a dev command runs, output prefixed by target', async () => {
    const r = await fx.kit(['dev'])
    expect(r.code).toBe(0)
    expect(summary()).toEqual(['./apps/api wrangler dev', './apps/web astro dev'])
    expect(r.stdout).toMatch(/api +│ wrangler ok/)
    expect(r.stdout).toMatch(/web +│ astro ok/)
  })

  test('bare includes workspace.dev as its own lane', async () => {
    editConfig("prepare: 'prep',", "prepare: 'prep', dev: 'serve --all',")
    const r = await fx.kit(['dev', '--dry-run', '--json'])
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.stdout)
    expect(doc.plan.map((l: { target: string }) => l.target)).toEqual(['workspace', 'api', 'web'])
    expect(doc.plan[0].commands[0]).toEqual({ cmd: ['sh', '-c', 'serve --all'], cwd: '.' })
    expect(fx.calls()).toEqual([])
  })

  test('one target runs attached; several run together with extra args', async () => {
    expect((await fx.kit(['dev', 'web'])).code).toBe(0)
    expect(summary()).toEqual(['./apps/web astro dev'])
    expect((await fx.kit(['dev', 'api', 'web', '--', '--port', '9'])).code).toBe(0)
    expect(summary()).toEqual([
      './apps/api wrangler dev --port 9',
      './apps/web astro dev',
      './apps/web astro dev --port 9',
    ])
  })

  test('a named target without a dev command, or an unknown one, is a usage error', async () => {
    expect((await fx.kit(['dev', 'client'])).code).toBe(2)
    const r = await fx.kit(['dev', 'apu'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('Did you mean "api"?')
    expect(fx.calls()).toEqual([])
  })

  test('--env reaches the targets that declare it; none declaring it is a usage error', async () => {
    expect((await fx.kit(['dev', 'api', '--env', 'staging'])).code).toBe(2)
    expect((await fx.kit(['dev', '--env', 'prod'])).code).toBe(2)
    const r = await fx.kit(['dev', '--env', 'staging', '--dry-run', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).plan.map((l: { target: string }) => l.target)).toEqual(['api', 'web'])
  })

  test('a server that fails stops the others and exits 1', async () => {
    fx.script('astro', 'exec sleep 20')
    fx.fail('wrangler', 3, 'port in use')
    const started = Date.now()
    const r = await fx.kit(['dev'])
    expect(r.code).toBe(1)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(r.stdout).toContain('port in use')
    expect(r.stdout).toContain('exited with 3')
  })

  test('--json: one document on stdout, server output on stderr', async () => {
    const r = await fx.kit(['dev', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({
      ok: true,
      interrupted: false,
      targets: [
        { name: 'api', code: 0 },
        { name: 'web', code: 0 },
      ],
    })
    expect(r.stderr).toContain('wrangler ok')
  })

  test('Ctrl-C stops every server and exits 130', async () => {
    fx.script('astro', 'exec sleep 20')
    fx.script('wrangler', 'exec sleep 20')
    const proc = fx.spawn(['dev'])
    await Bun.sleep(1000)
    const started = Date.now()
    proc.kill('SIGINT')
    expect(await proc.exited).toBe(130)
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})

describe('dev: watch and ready', () => {
  const order = () => join(fx.dir, 'order.txt')
  const api = (dev: string) => editConfig("build: 'bun run build'", `dev: ${dev}`)
  const lines = () => (existsSync(order()) ? readFileSync(order(), 'utf8').trim().split('\n') : [])

  test('the watcher starts first and run waits for ready.file', async () => {
    api("{ watch: 'serve --watch', ready: { file: 'dist/ready' } }")
    fx.script(
      'serve',
      'echo watch >> ../../order.txt; sleep 1; mkdir -p dist; echo built >> ../../order.txt; touch dist/ready; exec sleep 20',
    )
    fx.script(
      'wrangler',
      'echo run >> ../../order.txt; [ -f dist/ready ] && echo run-saw-ready >> ../../order.txt',
    )
    const r = await fx.kit(['dev', 'api'])
    expect(r.code).toBe(0)
    expect(lines()).toEqual(['watch', 'built', 'run', 'run-saw-ready'])
  })

  test('ready.line starts run when a watcher prints a matching line', async () => {
    api("{ watch: 'serve', ready: { line: 'compiled \\\\d+ files' } }")
    fx.script('serve', 'sleep 1; printf "\\033[32mcompiled 12 files\\033[0m\\n"; exec sleep 20')
    fx.script('wrangler', 'echo run >> ../../order.txt')
    const r = await fx.kit(['dev', 'api'])
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('compiled 12 files')
    expect(lines()).toEqual(['run'])
  })

  test('a timeout exits 1, never starts run and stops the other lanes', async () => {
    api("{ watch: 'serve', ready: { file: 'dist/never', timeout: 1 } }")
    fx.script('serve', 'exec sleep 20')
    fx.script('astro', 'exec sleep 20')
    const started = Date.now()
    const r = await fx.kit(['dev'])
    expect(r.code).toBe(1)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(r.stdout).toContain('watch not ready after 1s (')
    expect(fx.calls().some((c) => c.bin === 'wrangler')).toBe(false)
  })

  test('a watcher that fails stops the main command and fails the lane', async () => {
    api("{ watch: 'serve' }")
    fx.script('serve', 'sleep 1; echo boom; exit 3')
    fx.script('wrangler', 'exec sleep 20')
    const started = Date.now()
    const r = await fx.kit(['dev', 'api'])
    expect(r.code).toBe(1)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(r.stdout).toContain('boom')
    expect(r.stdout).toContain('watch exited with 3')
  })

  test('watchers are stopped when the main command ends', async () => {
    api("{ watch: 'serve' }")
    fx.script('serve', 'echo $$ > ../../watch.pid; exec sleep 30')
    fx.script('wrangler', 'sleep 1')
    const r = await fx.kit(['dev', 'api'])
    expect(r.code).toBe(0)
    const pid = Number(readFileSync(join(fx.dir, 'watch.pid'), 'utf8'))
    expect(pid).toBeGreaterThan(0)
    expect(() => process.kill(pid, 0)).toThrow()
  })

  test('--dry-run --json lists the watchers and ready', async () => {
    api("{ watch: ['serve a', 'serve b'], ready: { file: 'dist/ready', timeout: 30 } }")
    const r = await fx.kit(['dev', 'api', '--dry-run', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).plan[0]).toEqual({
      target: 'api',
      commands: [{ cmd: ['bun', 'x', 'wrangler', 'dev'], cwd: 'apps/api' }],
      watch: [
        { cmd: ['sh', '-c', 'serve a'], cwd: 'apps/api' },
        { cmd: ['sh', '-c', 'serve b'], cwd: 'apps/api' },
      ],
      ready: { file: 'apps/api/dist/ready', timeout: 30 },
    })
    expect(fx.calls()).toEqual([])
  })
})

describe('dev: Ctrl-C with watchers', () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const pid = () => Number(readFileSync(join(fx.dir, 'watch.pid'), 'utf8'))
  const waitFor = async (what: () => boolean) => {
    for (let i = 0; i < 100 && !what(); i++) await Bun.sleep(100)
  }

  for (const [name, ready] of [
    ['during the ready wait', "{ watch: 'serve', ready: { file: 'dist/never' } }"],
    ['while the server runs', "{ watch: 'serve' }"],
  ] as const) {
    test(`SIGINT ${name} leaves no watcher`, async () => {
      editConfig("build: 'bun run build'", `dev: ${ready}`)
      fx.script('serve', 'echo $$ > ../../watch.pid; exec sleep 60')
      fx.script('wrangler', 'exec sleep 60')
      const proc = fx.spawn(['dev', 'api'])
      await waitFor(() => existsSync(join(fx.dir, 'watch.pid')))
      await Bun.sleep(500)
      const watcher = pid()
      expect(alive(watcher)).toBe(true)
      proc.kill('SIGINT')
      expect(await proc.exited).toBe(130)
      expect(alive(watcher)).toBe(false)
    })
  }
})
