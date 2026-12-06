import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configSchema } from '../../src/config/schema'
import { COMPARE_FILE_LIMIT, dropIgnored, eventBase, resolveChanges } from '../../src/lib/affected'
import { affectedTargets, touches } from '../../src/lib/targets'

const dirs: string[] = []
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'kit-affected-'))
  dirs.push(d)
  return d
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const sh = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
  return r.stdout.toString().trim()
}

const parse = (c: object) => configSchema.parse({ name: 'x', ...c })

describe('affected.ignore', () => {
  const config = parse({
    affected: { ignore: ['**/*.md', 'docs/**', '.github/**', '!.github/workflows/ci.yml'] },
    targets: { client: { kind: 'vite', dir: 'apps/client' } },
  })
  test('drops matches, and a ! entry keeps a file', () => {
    expect(
      dropIgnored('/r', config, [
        'README.md',
        'docs/a.txt',
        '.github/x.yml',
        '.github/workflows/ci.yml',
        'apps/client/a.ts',
      ]),
    ).toEqual(['.github/workflows/ci.yml', 'apps/client/a.ts'])
  })
  test('no ignore keeps every file', () => {
    expect(dropIgnored('/r', parse({}), ['a.md'])).toEqual(['a.md'])
  })
  test('--staged is not filtered: touches takes the raw files', () => {
    expect(touches('/r', config.targets.client!, ['apps/client/README.md'])).toBe(true)
  })
})

describe('root target with paths', () => {
  const two = (rootPaths?: string[]) =>
    parse({
      targets: {
        app: { kind: 'kotlin', dir: '.', ...(rootPaths ? { paths: rootPaths } : {}) },
        admin: { kind: 'vite', dir: 'admin' },
      },
    })
  test('without paths it is affected by every change', () => {
    expect(affectedTargets('/r', two(), ['admin/a.ts'])).toEqual(['app', 'admin'])
  })
  test('with paths only those files affect it, and unclaimed files still affect all', () => {
    const c = two(['mobile/**', '!mobile/docs/**'])
    expect(affectedTargets('/r', c, ['admin/a.ts'])).toEqual(['admin'])
    expect(affectedTargets('/r', c, ['mobile/a.kt'])).toEqual(['app'])
    expect(affectedTargets('/r', c, ['stray.txt'])).toEqual(['app', 'admin'])
  })
  test('touches (--staged) uses the same rule', () => {
    const t = two(['mobile/**']).targets.app!
    expect(touches('/r', t, ['mobile/a.kt'])).toBe(true)
    expect(touches('/r', t, ['admin/a.ts'])).toBe(false)
    expect(touches('/r', two().targets.app!, ['admin/a.ts'])).toBe(true)
  })
})

describe('eventBase', () => {
  const dir = scratch()
  const env = (name: string, payload: object) => {
    const p = join(dir, `${name}.json`)
    writeFileSync(p, JSON.stringify(payload))
    return { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: p }
  }
  test('pull_request, pull_request_target, push, merge_group', () => {
    expect(eventBase(env('pull_request', { pull_request: { base: { sha: 'aaa' } } }))).toEqual({
      base: 'aaa',
    })
    expect(eventBase(env('pull_request_target', { pull_request: { base: { sha: 'bbb' } } }))).toEqual({
      base: 'bbb',
    })
    expect(eventBase(env('push', { before: 'ccc' }))).toEqual({ base: 'ccc' })
    expect(eventBase(env('merge_group', { merge_group: { base_sha: 'ddd' } }))).toEqual({ base: 'ddd' })
  })
  test('an all-zeros before is a new branch', () => {
    expect(eventBase(env('push', { before: '0'.repeat(40) }))).toEqual({ newBranch: true })
  })
  test('other events, a missing file, or outside Actions use the default', () => {
    expect(eventBase(env('schedule', {}))).toBeUndefined()
    expect(
      eventBase({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: '/nope' }),
    ).toBeUndefined()
    expect(eventBase({ ...env('push', { before: 'ccc' }), GITHUB_ACTIONS: 'false' })).toBeUndefined()
  })
})

describe('resolveChanges', () => {
  const config = parse({
    affected: { ignore: ['**/*.md'] },
    targets: { client: { kind: 'vite', dir: 'apps/client' } },
  })
  const repo = () => {
    const d = scratch()
    sh(d, 'init', '-q', '-b', 'main')
    sh(d, 'config', 'user.email', 'k@e.x')
    sh(d, 'config', 'user.name', 'k')
    writeFileSync(join(d, 'a'), '1')
    sh(d, 'add', '.')
    sh(d, 'commit', '-q', '-m', 'one')
    const first = sh(d, 'rev-parse', 'HEAD')
    writeFileSync(join(d, 'b.md'), '2')
    writeFileSync(join(d, 'c'), '2')
    sh(d, 'add', '.')
    sh(d, 'commit', '-q', '-m', 'two')
    return { d, first }
  }
  const missing = 'f'.repeat(40)
  const actions = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't' }
  const reply = (body: unknown, ok = true) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return { ok, json: async () => body } as Response
    }) as typeof fetch
  const calls: { url: string; init?: RequestInit }[] = []

  test('git: the files since the base, ignore applied, base sha reported', async () => {
    const { d, first } = repo()
    const r = await resolveChanges(d, config, first, { env: {} })
    expect(r).toMatchObject({ source: 'git', baseSha: first, files: ['c'] })
  })

  test('push event on main: before is the base, not HEAD itself', async () => {
    const { d, first } = repo()
    const p = join(scratch(), 'e.json')
    writeFileSync(p, JSON.stringify({ before: first }))
    const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: p }
    expect(await resolveChanges(d, config, undefined, { env })).toMatchObject({
      files: ['c'],
      baseSha: first,
    })
  })

  test('new branch: every target, reason new-branch', async () => {
    const { d } = repo()
    const p = join(scratch(), 'e.json')
    writeFileSync(p, JSON.stringify({ before: '0'.repeat(40) }))
    const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: p }
    expect(await resolveChanges(d, config, undefined, { env })).toMatchObject({
      reason: 'new-branch',
      base: null,
    })
  })

  test('compare API: files and previous_filename, ignore applied, token and GHES url used', async () => {
    const { d } = repo()
    calls.length = 0
    const body = {
      files: [
        { filename: 'apps/client/a.ts' },
        { filename: 'new/x.ts', previous_filename: 'old/x.ts' },
        { filename: 'n.md' },
      ],
    }
    const env = { ...actions, GITHUB_API_URL: 'https://ghe.example/api/v3' }
    const r = await resolveChanges(d, config, missing, { env, fetch: reply(body) })
    expect(r).toMatchObject({
      source: 'github-api',
      baseSha: missing,
      files: ['apps/client/a.ts', 'new/x.ts', 'old/x.ts'],
    })
    expect(calls[0]!.url).toStartWith(`https://ghe.example/api/v3/repos/o/r/compare/${missing}...`)
    expect((calls[0]!.init!.headers as Record<string, string>).authorization).toBe('Bearer t')
  })

  test('compare API: 300 files means every target', async () => {
    const { d } = repo()
    const files = Array.from({ length: COMPARE_FILE_LIMIT }, (_, i) => ({ filename: `f${i}` }))
    const r = await resolveChanges(d, config, missing, { env: actions, fetch: reply({ files }) })
    expect(r).toMatchObject({ source: 'github-api', reason: 'too-many-files' })
    expect(r.files).toBeUndefined()
  })

  test('compare API: a failure means every target', async () => {
    const { d } = repo()
    const bad = await resolveChanges(d, config, missing, { env: actions, fetch: reply({}, false) })
    expect(bad).toMatchObject({ reason: 'base-not-found', base: null })
    const thrown = await resolveChanges(d, config, missing, {
      env: actions,
      fetch: (async () => {
        throw new Error('offline')
      }) as unknown as typeof fetch,
    })
    expect(thrown.reason).toBe('base-not-found')
  })

  test('without a token the warning names fetch-depth and GH_TOKEN', async () => {
    const { d } = repo()
    const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'o/r' }
    const r = await resolveChanges(d, config, missing, { env, fetch: reply({}) })
    expect(r.reason).toBe('base-not-found')
    expect(r.hint).toContain('fetch-depth: 0')
    expect(r.hint).toContain('GH_TOKEN')
  })
})
