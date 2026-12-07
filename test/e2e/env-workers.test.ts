import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

const KIT = resolve(import.meta.dir, '../..')
let fx: Fixture

const names = (list: string[]) => JSON.stringify(list.map((name) => ({ name, type: 'secret_text' })))

/** A wrangler whose `secret list` prints the names for the target dir it runs in. */
const listing = (edge: string[], admin: string[]) =>
  `echo "$PWD wrangler $*" >> "${fx.dir}/.w.log"
` + `case "$PWD" in *edge) echo '${names(edge)}' ;; *) echo '${names(admin)}' ;; esac`

beforeEach(async () => {
  fx = fixture('infra', ['wrangler', 'gh'])
  symlinkSync(join(KIT, 'node_modules/zod'), join(fx.dir, 'node_modules/zod'))
  await fx.kit(['env', 'sync'])
  fx.script('gh', `echo '[{"name":"DEPLOY_TOKEN"}]'`)
  fx.script('wrangler', listing(['API_SECRET', 'OPTIONAL_KEY'], ['API_SECRET']))
})
afterEach(() => fx.cleanup())

const wranglerCalls = () =>
  existsSync(join(fx.dir, '.w.log'))
    ? readFileSync(join(fx.dir, '.w.log'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => l.replace(/^\S*\/apps\//, './apps/'))
    : []

describe('env check --workers', () => {
  test('ok: lists every target from its dir', async () => {
    const r = await fx.kit(['env', 'check', '--workers', '--json'])
    expect(r.code).toBe(0)
    const out = JSON.parse(r.stdout)
    expect(out.ok).toBe(true)
    expect(out.workers).toEqual({
      edge: { status: 'ok', missing: [], optionalMissing: [] },
      admin: { status: 'ok', missing: [], optionalMissing: [] },
    })
    expect(wranglerCalls().filter((c) => c.includes('wrangler'))).toEqual([
      './apps/edge wrangler secret list --format json',
      './apps/admin wrangler secret list --format json',
    ])
  })

  test('missing: names the secrets and the push command; exit 3', async () => {
    fx.script('wrangler', listing(['OPTIONAL_KEY'], ['API_SECRET']))
    const r = await fx.kit(['env', 'check', '--workers', '--json'])
    expect(r.code).toBe(3)
    const out = JSON.parse(r.stdout)
    expect(out.ok).toBe(false)
    expect(out.workers.edge).toEqual({
      status: 'missing',
      missing: ['API_SECRET'],
      optionalMissing: [],
    })
    expect(out.workers.admin.status).toBe('ok')
    const text = await fx.kit(['env', 'check', '--workers'])
    expect(text.stderr).toContain('Worker secrets missing on edge: API_SECRET')
    expect(text.stderr).toContain('kit env push --target edge')
  })

  test('an optional name the Worker lacks is a warning: status ok, exit 0, listed as optionalMissing', async () => {
    fx.script('wrangler', listing(['API_SECRET'], ['API_SECRET']))
    const r = await fx.kit(['env', 'check', '--workers', '--json'])
    expect(r.code).toBe(0)
    const out = JSON.parse(r.stdout)
    expect(out.ok).toBe(true)
    expect(out.workers.edge).toEqual({ status: 'ok', missing: [], optionalMissing: ['OPTIONAL_KEY'] })
    const text = await fx.kit(['env', 'check', '--workers'])
    expect(text.code).toBe(0)
    expect(text.stderr).toContain('Worker secrets on edge: optional OPTIONAL_KEY unset')
  })

  test('a required name missing still fails beside a missing optional one', async () => {
    fx.script('wrangler', listing([], ['API_SECRET']))
    const out = JSON.parse((await fx.kit(['env', 'check', '--workers', '--json'])).stdout)
    expect(out.workers.edge).toEqual({
      status: 'missing',
      missing: ['API_SECRET'],
      optionalMissing: ['OPTIONAL_KEY'],
    })
  })

  test('error: an unreadable list is an error with the stderr tail', async () => {
    fx.script('wrangler', 'echo "Authentication error [code: 10000]" >&2; exit 1')
    const r = await fx.kit(['env', 'check', '--workers', '--json'])
    expect(r.code).toBe(3)
    const out = JSON.parse(r.stdout)
    expect(out.ok).toBe(false)
    expect(out.workers.edge.status).toBe('error')
    expect(out.workers.edge.error).toContain('Authentication error')
  })

  test('named target only; unknown target is a usage error listing the valid ones', async () => {
    const one = await fx.kit(['env', 'check', '--workers', 'admin', '--json'])
    expect(Object.keys(JSON.parse(one.stdout).workers)).toEqual(['admin'])
    const bad = await fx.kit(['env', 'check', '--workers', 'nope'])
    expect(bad.code).toBe(2)
    expect(bad.stderr).toContain('"nope"')
    expect(bad.stderr).toContain('edge, admin')
  })

  test('--env reaches wrangler', async () => {
    const r = await fx.kit(['env', 'check', '--workers', 'edge', '--env', 'production'])
    expect(r.code).toBe(0)
    expect(wranglerCalls()).toContain('./apps/edge wrangler secret list --format json --env production')
  })

  test('--schema-only conflicts with --workers', async () => {
    const r = await fx.kit(['env', 'check', '--workers', '--schema-only'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('--schema-only')
  })

  test('without --workers wrangler is never run, and --json carries no workers', async () => {
    const r = await fx.kit(['env', 'check', '--json'])
    expect(JSON.parse(r.stdout).workers).toBeUndefined()
    expect(wranglerCalls().filter((c) => c.includes('wrangler'))).toEqual([])
  })
})

describe('env push --worker-env', () => {
  test('pushes to the named wrangler environment, never GitHub', async () => {
    const r = await fx.kit(['env', 'push', '--target', 'edge', '--worker-env', 'staging', '--yes', '--json'])
    expect(r.code).toBe(0)
    const out = JSON.parse(r.stdout)
    expect(out.outcomes).toEqual([
      { destination: 'edge', workerEnv: 'staging', key: 'API_SECRET', status: 'pushed' },
      { destination: 'edge', workerEnv: 'staging', key: 'OPTIONAL_KEY', status: 'skipped-optional' },
    ])
    const calls = wranglerCalls()
    expect(calls).toContain('./apps/edge wrangler secret list --format json --env staging')
    expect(calls).toContain('./apps/edge wrangler secret put API_SECRET --env staging')
    expect(fx.calls().some((c) => c.bin === 'gh')).toBe(false)
    expect(r.stdout + r.stderr).not.toContain('s3cr3t-value')
  })

  test('--workers skips a target without the env and never runs wrangler there', async () => {
    const r = await fx.kit(['env', 'push', '--workers', '--worker-env', 'staging', '--dry-run'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('admin  skipped (no env "staging")')
    expect(wranglerCalls().some((c) => c.includes('/apps/admin') || c.includes('./apps/admin'))).toBe(false)
    expect(wranglerCalls().length).toBeGreaterThan(0)
  })

  test('exclusive with --github; an unknown env or a target lacking it exits 2 listing envs', async () => {
    const gh = await fx.kit(['env', 'push', '--worker-env', 'staging', '--github'])
    expect(gh.code).toBe(2)
    const unknown = await fx.kit(['env', 'push', '--target', 'edge', '--worker-env', 'nope'])
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain('staging')
    const lacking = await fx.kit(['env', 'push', '--target', 'admin', '--worker-env', 'staging'])
    expect(lacking.code).toBe(2)
    const none = await fx.kit(['env', 'push', '--workers', '--worker-env', 'nope'])
    expect(none.code).toBe(2)
    expect(wranglerCalls().filter((c) => c.includes('secret put'))).toEqual([])
  })

  test('env check --worker-env is an alias of --env; the hint names it', async () => {
    const r = await fx.kit(['env', 'check', '--workers', 'edge', '--worker-env', 'staging'])
    expect(r.code).toBe(0)
    expect(wranglerCalls()).toContain('./apps/edge wrangler secret list --format json --env staging')
    fx.script('wrangler', listing([], ['API_SECRET']))
    const miss = await fx.kit(['env', 'check', '--workers', 'edge', '--worker-env', 'staging'])
    expect(miss.code).toBe(3)
    expect(miss.stderr).toContain('kit env push --target edge --worker-env staging')
    const clash = await fx.kit(['env', 'check', '--workers', '--env', 'a', '--worker-env', 'b'])
    expect(clash.code).toBe(2)
  })
})

describe('env sync [paths]', () => {
  const dropRequired = () =>
    writeFileSync(
      join(fx.dir, '.env'),
      'API_SECRET=s3cr3t-value-0123456789\nDEPLOY_TOKEN=ghp_token_value_xyz\n',
    )

  test('with paths only the keys those outputs read are validated', async () => {
    dropRequired()
    const r = await fx.kit(['env', 'sync', 'apps/admin/.dev.vars'])
    expect(r.code).toBe(0)
    expect((await fx.kit(['env', 'sync'])).code).toBe(3)
  })

  test('an invalid key the named output reads still fails; unknown path exits 2', async () => {
    dropRequired()
    expect((await fx.kit(['env', 'sync', 'apps/edge/.dev.vars'])).code).toBe(3)
    const bad = await fx.kit(['env', 'sync', 'nope.json'])
    expect(bad.code).toBe(2)
    expect(bad.stderr).toContain('apps/edge/.dev.vars')
  })
})

describe('empty or option-like --worker-env', () => {
  test.each([[[]], [['--dry-run']]])('push --worker-env "" exits 2 and plans nothing %p', async (extra) => {
    for (const value of ['', '  ', '-x']) {
      const r = await fx.kit(['env', 'push', '--worker-env', value, '--yes', ...extra])
      expect(r.code).toBe(2)
    }
    expect(wranglerCalls()).toEqual([])
    expect(fx.calls().some((c) => c.bin === 'gh')).toBe(false)
  })

  test('check --worker-env "" exits 2 without running wrangler', async () => {
    const r = await fx.kit(['env', 'check', '--workers', '--worker-env', ''])
    expect(r.code).toBe(2)
    expect(wranglerCalls()).toEqual([])
  })
})

describe('env sync: object-level schema issues', () => {
  test('a (root) issue still fails a narrowed sync', async () => {
    writeFileSync(
      join(fx.dir, '.kit/env.ts'),
      `import { z } from 'zod'
export default z
  .object({ API_SECRET: z.string(), PUBLIC_URL: z.string().optional() })
  .refine(() => false, 'whole env is invalid')
`,
    )
    const r = await fx.kit(['env', 'sync', 'apps/admin/.dev.vars'])
    expect(r.code).toBe(3)
    expect(r.stderr).toContain('whole env is invalid')
  })
})

describe('base64 output through the CLI', () => {
  const FILE = 'apps/edge/key.bin'
  const bytes = Buffer.from([0, 1, 2, 250, 255])
  const withOutput = () => {
    const config = join(fx.dir, 'kit.config.ts')
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace(
        'outputs: {',
        `outputs: {\n      '${FILE}': { base64: 'KEY_B64' },`,
      ),
    )
  }
  const env = () => ({ KEY_B64: bytes.toString('base64') })

  test('sync writes the bytes at 0600; check exits 3 when the file is stale', async () => {
    withOutput()
    const r = await fx.kit(['env', 'sync', FILE], { env: env() })
    expect(r.code).toBe(0)
    expect(statSync(join(fx.dir, FILE)).mode & 0o777).toBe(0o600)
    expect(new Uint8Array(readFileSync(join(fx.dir, FILE)))).toEqual(new Uint8Array(bytes))
    expect(r.stdout + r.stderr).not.toContain(bytes.toString('base64'))
    expect((await fx.kit(['env', 'check'], { env: env() })).code).toBe(0)
    writeFileSync(join(fx.dir, FILE), Buffer.from([9, 9]))
    const stale = await fx.kit(['env', 'check'], { env: env() })
    expect(stale.code).toBe(3)
    expect(stale.stderr).toContain(`${FILE} stale`)
    expect(stale.stderr).not.toContain(bytes.toString('base64'))
  })
})
