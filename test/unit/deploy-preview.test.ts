import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runPreview } from '../../src/commands/_preview'
import { configSchema } from '../../src/config/schema'
import { builtOutputs } from '../../src/lib/worker'
import { KitError } from '../../src/lib/errors'

const root = mkdtempSync(join(tmpdir(), 'kit-preview-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
mkdirSync(join(root, 'api'), { recursive: true })
writeFileSync(join(root, 'api/wrangler.jsonc'), '{ "name": "api" }')

const config = (extra: object = {}) =>
  configSchema.parse({ name: 'x', targets: { api: { kind: 'worker', dir: 'api', ...extra } } })

/** runPreview with an install that records whether it ran. */
async function preview(cfg: ReturnType<typeof config>, opts: { env?: string }) {
  let installed = false
  const ctx = { root, config: cfg, flags: { dryRun: true }, log: {}, rest: [] } as never
  const result = await runPreview(ctx, ['api'], {
    ...opts,
    comment: false,
    install: async () => {
      installed = true
    },
  }).then(
    () => undefined,
    (e: unknown) => e,
  )
  return { installed, error: result }
}

describe('kit deploy --preview validates before it installs', () => {
  test('an unknown --env', async () => {
    const { installed, error } = await preview(config({ envs: ['staging'] }), { env: 'nope' })
    expect(error).toBeInstanceOf(KitError)
    expect(installed).toBe(false)
  })

  test('a target with no preview (deploy: false)', async () => {
    const { installed, error } = await preview(config({ deploy: false }), {})
    expect(error).toBeInstanceOf(KitError)
    expect(installed).toBe(false)
  })

  test('a valid preview installs', async () => {
    const out = process.stdout.write.bind(process.stdout)
    process.stdout.write = (() => true) as never
    try {
      const { installed } = await preview(config({ envs: ['staging'] }), { env: 'staging' })
      expect(installed).toBe(true)
    } finally {
      process.stdout.write = out
    }
  })
})

describe('kit deploy --preview --no-build', () => {
  const plan = async (cfg: ReturnType<typeof config>, opts: { build?: boolean; alias?: string }) => {
    let out = ''
    const write = process.stdout.write.bind(process.stdout)
    process.stdout.write = ((c: string) => ((out += c), true)) as never
    const ctx = { root, config: cfg, flags: { dryRun: true, json: true }, log: {}, rest: [] } as never
    try {
      await runPreview(ctx, ['api'], { ...opts, comment: false })
    } catch (e) {
      return { error: e }
    } finally {
      process.stdout.write = write
    }
    return { plan: JSON.parse(out) as { alias?: string; build: boolean; plan: string[] } }
  }
  const custom = { deploy: ['bun run build', 'wrangler deploy'], build: 'bun run build' }

  test('the plan has no build step, and --alias replaces the branch', async () => {
    const withBuild = await plan(config(custom), { alias: 'pr-12' })
    expect(withBuild.plan?.plan.some((s) => s.includes('bun run build'))).toBe(true)
    const r = await plan(config(custom), { build: false, alias: 'PR_12' })
    expect(r.plan?.build).toBe(false)
    expect(r.plan?.alias).toBe('pr-12')
    expect(r.plan?.plan.some((s) => s.includes('bun run build'))).toBe(false)
    expect(r.plan?.plan.at(-1)).toContain('--preview-alias pr-12')
  })

  test('skips the "needs a build" refusal, but not a missing output', async () => {
    expect((await plan(config({ deploy: 'bun run ship' }), {})).error).toBeInstanceOf(KitError)
    expect((await plan(config({ deploy: 'bun run ship' }), { build: false })).error).toBeUndefined()
    writeFileSync(join(root, 'api/wrangler.jsonc'), '{ "name": "api", "assets": { "directory": "./dist" } }')
    expect((await plan(config({ deploy: 'bun run ship' }), { build: false })).error).toBeInstanceOf(KitError)
    mkdirSync(join(root, 'api/dist'))
    expect((await plan(config({ deploy: 'bun run ship' }), { build: false })).error).toBeUndefined()
  })

  test('an invalid alias is a usage error', async () => {
    expect((await plan(config(custom), { alias: '12' })).error).toBeInstanceOf(KitError)
  })

  test('builtOutputs reads assets.directory and main, the env override first', () => {
    expect(builtOutputs({ main: 'src/i.ts', assets: { directory: './dist' } })).toEqual([
      './dist',
      'src/i.ts',
    ])
    expect(builtOutputs({ main: 'a', env: { s: { main: 'b' } } }, 's')).toEqual(['b'])
    expect(builtOutputs({ name: 'x' })).toEqual([])
  })
})
