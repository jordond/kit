import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { configSchema, type KitConfig } from '../../src/config/schema'
import {
  accountTarget,
  d1Args,
  ensureWrangler,
  parseSecretNames,
  pinCloudflareAccount,
  readAccountId,
  resolveAccountId,
  resolveD1,
  sqlString,
  wrangler,
} from '../../src/lib/cloudflare'
import { childEnv } from '../../src/lib/proc'

const root = resolve(import.meta.dir, '../fixtures/infra')
const config = configSchema.parse((await import(`${root}/kit.config.ts`)).default)
const EDGE_ID = '0123456789abcdef0123456789abcdef'

const withCloudflare = (cloudflare: KitConfig['cloudflare']): KitConfig => ({ ...config, cloudflare })

describe('readAccountId', () => {
  test('reads jsonc (comments and all) and toml', () => {
    expect(readAccountId(join(root, 'apps/edge')).id).toBe(EDGE_ID)
    expect(readAccountId(join(root, 'apps/analytics')).id).toBe('fedcba9876543210fedcba9876543210')
  })

  test('no wrangler config → nothing; a config without the key → file but no id', () => {
    expect(readAccountId(join(root, 'apps/admin'))).toEqual({})
    const dir = mkdtempSync(join(tmpdir(), 'kit-cf-'))
    writeFileSync(join(dir, 'wrangler.json'), '{ "name": "x" }')
    expect(readAccountId(dir)).toEqual({ file: join(dir, 'wrangler.json'), id: undefined })
  })
})

describe('readAccountId picks the top-level key only', () => {
  const A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  const C = 'cccccccccccccccccccccccccccccccc'
  const write = (name: string, text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'kit-cf-'))
    writeFileSync(join(dir, name), text)
    return readAccountId(dir).id
  }

  test('jsonc: commented-out ids and env blocks are ignored; trailing commas parse', () => {
    const text = `{
      // "account_id": "${A}",
      /* "account_id": "${B}", */
      "name": "x", // trailing comment with a "quote"
      "url": "https://example.com/*not-a-comment*/",
      "env": { "staging": { "account_id": "${B}", }, },
      "account_id": "${C}",
    }`
    expect(write('wrangler.jsonc', text)).toBe(C)
  })

  test('jsonc: only an env block has one → undefined', () => {
    expect(write('wrangler.jsonc', `{ "env": { "prod": { "account_id": "${A}" } } }`)).toBeUndefined()
  })

  test('toml: an [env.*] account_id is not the top-level one', () => {
    expect(write('wrangler.toml', `name = "x"\n[env.staging]\naccount_id = "${A}"\n`)).toBeUndefined()
    const text = `# account_id = "${A}"\naccount_id = "${C}"\n[env.x]\naccount_id = "${B}"\n`
    expect(write('wrangler.toml', text)).toBe(C)
  })
})

describe('resolveAccountId', () => {
  test('from-wrangler reads the first d1 entry target', () => {
    expect(accountTarget(root, config)).toBe('edge')
    expect(resolveAccountId(root, config)).toBe(EDGE_ID)
  })

  test('without d1, the first worker target', () => {
    const c = withCloudflare({ accountId: 'from-wrangler' })
    expect(accountTarget(root, c)).toBe('edge')
    expect(resolveAccountId(root, c)).toBe(EDGE_ID)
  })

  test('a literal id is used as is; unset → undefined', () => {
    expect(resolveAccountId(root, withCloudflare({ accountId: 'abc' }))).toBe('abc')
    expect(resolveAccountId(root, withCloudflare(undefined))).toBeUndefined()
  })

  test('throws exit 3 rather than guessing when the key is missing', () => {
    const c = withCloudflare({ accountId: 'from-wrangler', d1: { db: { name: 'x', target: 'admin' } } })
    expect(() => resolveAccountId(root, c)).toThrow(expect.objectContaining({ exitCode: 3 }))
  })
})

describe('pinCloudflareAccount', () => {
  // The failure this exists to prevent: an id the shell already exports (from another project)
  // would otherwise reach every spawned wrangler and retarget d1 and secret at that account.
  test('overrides an ambient account id for children', () => {
    const before = process.env.CLOUDFLARE_ACCOUNT_ID
    try {
      process.env.CLOUDFLARE_ACCOUNT_ID = 'deadbeefdeadbeefdeadbeefdeadbeef'
      expect(pinCloudflareAccount(root, config)).toBe(EDGE_ID)
      expect(childEnv().CLOUDFLARE_ACCOUNT_ID).toBe(EDGE_ID)
    } finally {
      if (before === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID
      else process.env.CLOUDFLARE_ACCOUNT_ID = before
    }
  })
})

describe('wrangler', () => {
  test('runs from the target dir through its package manager', () => {
    expect(wrangler(root, config, 'edge', 'secret', 'list')).toEqual({
      cmd: ['bun', 'x', 'wrangler', 'secret', 'list'],
      cwd: join(root, 'apps/edge'),
    })
  })
})

describe('parseSecretNames', () => {
  test('reads names, tolerates junk', () => {
    expect(parseSecretNames('[{"name":"A","type":"secret_text"},{"name":""},{}]')).toEqual(['A'])
    expect(parseSecretNames('not json')).toEqual([])
    expect(parseSecretNames('{}')).toEqual([])
  })
})

describe('resolveD1', () => {
  test('several databases and no --db: usage error listing them', () => {
    expect(() => resolveD1(config, undefined)).toThrow(expect.objectContaining({ exitCode: 2 }))
    try {
      resolveD1(config, undefined)
    } catch (e) {
      expect((e as { hint: string }).hint).toBe('Databases: db (infra-db), analytics (infra-analytics)')
    }
  })

  test('picks by key or by name; the only one by default', () => {
    expect(resolveD1(config, 'analytics').name).toBe('infra-analytics')
    expect(resolveD1(config, 'infra-db').key).toBe('db')
    const one = withCloudflare({ d1: { db: { name: 'only', target: 'edge' } } })
    expect(resolveD1(one, undefined).name).toBe('only')
  })

  test('several with one default: true; no --db picks it, --db still picks any', () => {
    const d1 = {
      main: { name: 'main-db', target: 'edge', default: true },
      analytics: { name: 'infra-analytics', target: 'analytics' },
    }
    const c = withCloudflare({ d1 })
    expect(resolveD1(c, undefined).name).toBe('main-db')
    expect(resolveD1(c, 'analytics').name).toBe('infra-analytics')
    const two = { ...config, cloudflare: { d1: { ...d1, analytics: { ...d1.analytics, default: true } } } }
    const issue = configSchema.safeParse(two).error?.issues[0]?.message
    expect(issue).toMatch(/Only one database can be the default/)
  })

  test('rejects an unknown --db rather than guessing; none configured is exit 3', () => {
    expect(() => resolveD1(config, 'nope')).toThrow(/Unknown D1 database "nope"/)
    expect(() => resolveD1(withCloudflare(undefined), undefined)).toThrow(
      expect.objectContaining({ exitCode: 3 }),
    )
  })
})

describe('d1Args', () => {
  const db = { key: 'analytics', name: 'infra-analytics', target: 'analytics' }
  test('passes the chosen database to migrate, list, create and exec', () => {
    expect(d1Args(db, { kind: 'migrate', remote: false })).toEqual([
      'd1',
      'migrations',
      'apply',
      'infra-analytics',
      '--local',
    ])
    expect(d1Args(db, { kind: 'list', remote: true })).toEqual([
      'd1',
      'migrations',
      'list',
      'infra-analytics',
      '--remote',
    ])
    expect(d1Args(db, { kind: 'create', migration: 'add_events' })).toEqual([
      'd1',
      'migrations',
      'create',
      'infra-analytics',
      'add_events',
    ])
    expect(d1Args(db, { kind: 'exec', remote: false, sql: 'SELECT 1', json: true })).toEqual([
      'd1',
      'execute',
      'infra-analytics',
      '--local',
      '--command',
      'SELECT 1',
      '--json',
    ])
    expect(d1Args(db, { kind: 'exec', remote: true, file: '/x.sql' })).toEqual([
      'd1',
      'execute',
      'infra-analytics',
      '--remote',
      '--file',
      '/x.sql',
    ])
  })
})

test('sqlString doubles embedded quotes', () => {
  expect(sqlString("O'Brien")).toBe("'O''Brien'")
})

describe('ensureWrangler', () => {
  // A repo whose worker `w` is its own npm package; a fake npm on PATH "installs" wrangler or not.
  async function attempt(installs: boolean, exit = 0) {
    const repo = mkdtempSync(join(tmpdir(), 'kit-ensure-'))
    const bin = join(repo, '.bin')
    mkdirSync(join(repo, 'w'), { recursive: true })
    mkdirSync(bin)
    writeFileSync(join(repo, 'w/package.json'), '{"devDependencies":{"wrangler":"*"}}')
    writeFileSync(join(repo, 'w/package-lock.json'), '{}')
    const body = installs ? 'mkdir -p node_modules/.bin && touch node_modules/.bin/wrangler' : ''
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "$PWD $*" >> "${repo}/calls"\n${body}\nexit ${exit}\n`)
    chmodSync(join(bin, 'npm'), 0o755)
    const cfg = { ...config, targets: { w: { kind: 'worker', dir: 'w' } } } as unknown as KitConfig
    const steps: string[] = []
    const ctx = {
      flags: { json: true, quiet: false },
      log: { step: (m: string) => steps.push(m) },
    } as unknown as Parameters<typeof ensureWrangler>[0]
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    try {
      const error = await ensureWrangler(ctx, repo, cfg, ['w', 'w']).then(
        () => undefined,
        (e: unknown) => e as { message: string; exitCode: number },
      )
      const calls = await Bun.file(join(repo, 'calls'))
        .text()
        .catch(() => '')
      return { error, steps, calls: calls.trim().split('\n').filter(Boolean), repo }
    } finally {
      process.env.PATH = path
      rmSync(repo, { recursive: true, force: true })
    }
  }

  test('installs once in the target install root when wrangler is missing', async () => {
    const r = await attempt(true)
    expect(r.error).toBeUndefined()
    expect(r.calls).toHaveLength(1)
    expect(r.calls[0]!.endsWith('/w install')).toBe(true)
    expect(r.steps).toEqual(['npm install (w): w has no wrangler installed'])
  })

  test('a failed install and a target without wrangler are errors that say so', async () => {
    const failed = await attempt(false, 1)
    expect(failed.error).toMatchObject({ message: 'npm install failed in w (exit 1)', exitCode: 1 })
    const absent = await attempt(false)
    expect(absent.error).toMatchObject({ message: 'No wrangler installed for target "w" (w)', exitCode: 4 })
  })

  test('an installed wrangler runs nothing', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'kit-ensure-ok-'))
    mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true })
    writeFileSync(join(repo, 'node_modules/.bin/wrangler'), '')
    const cfg = { ...config, targets: { w: { kind: 'worker', dir: '.' } } } as unknown as KitConfig
    const ctx = { flags: {}, log: { step: () => {} } } as unknown as Parameters<typeof ensureWrangler>[0]
    try {
      expect(await ensureWrangler(ctx, repo, cfg, ['w'])).toBeUndefined()
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
