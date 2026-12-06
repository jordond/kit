import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

let fx: Fixture

const git = (...args: string[]) => {
  const r = Bun.spawnSync(['git', ...args], { cwd: fx.dir, stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

const write = (path: string, content = 'x') => {
  mkdirSync(dirname(join(fx.dir, path)), { recursive: true })
  writeFileSync(join(fx.dir, path), content)
}

const commit = (path: string) => {
  write(path, path)
  git('add', path)
  git('commit', '-q', '-m', `feat: ${path}`)
}

beforeEach(() => {
  fx = fixture('bun-workers', ['prep'])
  // `api` also depends on shared code outside its dir.
  const cfg = join(fx.dir, 'kit.config.ts')
  writeFileSync(
    cfg,
    readFileSync(cfg, 'utf8').replace("build: 'bun run build' }", "paths: ['packages/shared/**'] }"),
  )
  write('.gitignore', '.fakebin/\n.calls.log\nnode_modules/\n')
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'kit@example.com')
  git('config', 'user.name', 'kit')
  git('config', 'commit.gpgsign', 'false')
  git('add', '-A')
  git('commit', '-q', '-m', 'chore: init')
  git('checkout', '-q', '-b', 'feature')
})
afterEach(() => fx.cleanup())

describe('kit affected', () => {
  test('text: one target per line on stdout, in config order; nothing changed exits 0', async () => {
    const none = await fx.kit(['affected', '--base', 'main'])
    expect(none.code).toBe(0)
    expect(none.stdout).toBe('')

    commit('apps/web/src/a.astro')
    commit('packages/shared/x.ts')
    const r = await fx.kit(['affected', '--base', 'main'])
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('api\nweb\n')
    expect(r.stderr).toBe('')
  })

  test('--json: base, affected, all and the files behind each target', async () => {
    commit('apps/web/src/a.astro')
    const r = await fx.kit(['affected', '--base', 'main', '--json'])
    expect(JSON.parse(r.stdout)).toEqual({
      base: 'main',
      baseSha: git('rev-parse', 'main'),
      source: 'git',
      affected: ['web'],
      all: ['api', 'web', 'client'],
      reasons: { web: ['apps/web/src/a.astro'] },
    })
  })

  test('positional names intersect with the affected targets', async () => {
    commit('apps/web/src/a.astro')
    commit('apps/client/a.kt')
    const r = await fx.kit(['affected', 'web', 'api', '--base', 'main', '--json'])
    expect(JSON.parse(r.stdout)).toMatchObject({ affected: ['web'], all: ['api', 'web'] })
    const bad = await fx.kit(['affected', 'nope', '--base', 'main'])
    expect(bad.code).not.toBe(0)
  })

  test('a file no target claims affects every target', async () => {
    commit('bun.lock')
    const r = await fx.kit(['affected', '--base', 'main', '--json'])
    const doc = JSON.parse(r.stdout)
    expect(doc.affected).toEqual(['api', 'web', 'client'])
    expect(doc.reasons.web).toEqual(['bun.lock'])
  })

  test('--staged picks by the staged files only', async () => {
    write('apps/client/a.kt')
    git('add', 'apps/client/a.kt')
    write('apps/web/b.astro')
    const r = await fx.kit(['affected', '--staged'])
    expect(r.stdout).toBe('client\n')
  })

  test('--staged reasons: a file no target claims is a reason for none', async () => {
    write('apps/client/a.kt')
    write('notes.txt')
    git('add', 'apps/client/a.kt', 'notes.txt')
    const r = await fx.kit(['affected', '--staged', '--json'])
    expect(JSON.parse(r.stdout)).toMatchObject({
      affected: ['client'],
      reasons: { client: ['apps/client/a.kt'] },
    })
  })

  test('the built-in kit target is listed and selected by a change under .kit/commands', async () => {
    write('.kit/commands/x.ts')
    git('add', '.kit/commands/x.ts')
    git('commit', '-q', '-m', 'feat: kit code')
    commit('.kit/commands/y.ts')
    const r = await fx.kit(['affected', '--base', 'main', '--json'])
    const doc = JSON.parse(r.stdout)
    expect(doc.affected).toEqual(['kit'])
    expect(doc.all).toEqual(['api', 'web', 'client', 'kit'])
    expect(doc.reasons).toEqual({ kit: ['.kit/commands/x.ts', '.kit/commands/y.ts'] })
  })

  test('a missing base reports every target and warns', async () => {
    const r = await fx.kit(['affected', '--base', 'nope'])
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('api\nweb\nclient\n')
    expect(r.stderr).toContain('base "nope" not found')
  })

  test('--github-output appends affected and one boolean per target', async () => {
    commit('apps/client/a.kt')
    const out = join(fx.dir, '.fakebin', 'gh-output') // git-ignored: not itself a change
    writeFileSync(out, 'prior=1\n')
    const r = await fx.kit(['affected', '--base', 'main', '--github-output'], { env: { GITHUB_OUTPUT: out } })
    expect(r.code).toBe(0)
    expect(readFileSync(out, 'utf8')).toBe(
      'prior=1\naffected=["client"]\napi=false\nweb=false\nclient=true\n',
    )
  })

  test('--github-output without GITHUB_OUTPUT is a clear usage error', async () => {
    const r = await fx.kit(['affected', '--base', 'main', '--github-output'], { env: { GITHUB_OUTPUT: '' } })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('GITHUB_OUTPUT')
  })
})
