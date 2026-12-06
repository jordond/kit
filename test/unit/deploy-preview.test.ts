import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runPreview } from '../../src/commands/_preview'
import { configSchema } from '../../src/config/schema'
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
