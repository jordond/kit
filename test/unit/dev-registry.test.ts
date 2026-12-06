import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configSchema } from '../../src/config/schema'
import { accountTarget, resolveAccountId } from '../../src/lib/cloudflare'
import { DEV_REGISTRY_VARIABLE, devRegistryEnv } from '../../src/lib/worker'

const root = mkdtempSync(join(tmpdir(), 'kit-dev-registry-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
mkdirSync(join(root, 'admin'))
mkdirSync(join(root, 'site'))
writeFileSync(
  join(root, 'admin/wrangler.jsonc'),
  '{\n  "name": "admin",\n  "account_id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"\n}',
)

const config = configSchema.parse({
  name: 'app',
  targets: {
    site: { kind: 'vite', dir: 'site' },
    admin: { kind: 'vite', dir: 'admin' },
    api: { kind: 'worker', dir: 'api' },
  },
  cloudflare: { accountId: 'from-wrangler' },
})

describe('devRegistryEnv', () => {
  const registry = join(root, '.wrangler', 'dev-registry')

  test('a Worker target gets the shared registry under the repo root', () => {
    expect(devRegistryEnv(root, config.targets.api!, {})).toEqual({ [DEV_REGISTRY_VARIABLE]: registry })
  })

  test('a vite target with a wrangler config is a Worker too', () => {
    expect(devRegistryEnv(root, config.targets.admin!, {})).toEqual({ [DEV_REGISTRY_VARIABLE]: registry })
  })

  test('a variable already set is left alone', () => {
    expect(devRegistryEnv(root, config.targets.api!, { [DEV_REGISTRY_VARIABLE]: '/elsewhere' })).toEqual({})
  })

  test('a target without a wrangler config is untouched', () => {
    expect(devRegistryEnv(root, config.targets.site!, {})).toEqual({})
  })
})

describe('a vite target with a wrangler config', () => {
  test('is where the account comes from when no worker-kind target has it', () => {
    const c = configSchema.parse({
      name: 'app',
      targets: { site: { kind: 'vite', dir: 'site' }, admin: { kind: 'vite', dir: 'admin' } },
      cloudflare: { accountId: 'from-wrangler' },
    })
    expect(accountTarget(root, c)).toBe('admin')
    expect(resolveAccountId(root, c)).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
  })
})
