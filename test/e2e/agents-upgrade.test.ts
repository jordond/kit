import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import pkg from '../../package.json' with { type: 'json' }
import { type Fixture, fixture } from '../helpers/fixture'

/** `kit agents upgrade` when the pin has not moved and npm has a newer release. */

let f: Fixture
let server: ReturnType<typeof Bun.serve>
beforeEach(() => {
  f = fixture('devices', ['bun'])
  writeFileSync(
    join(f.dir, 'package.json'),
    JSON.stringify({ name: 'app', devDependencies: { '@jordond/kit': `^${pkg.version}` } }),
  )
  server = Bun.serve({ port: 0, fetch: () => Response.json({ version: '9.9.9' }) })
})
afterEach(async () => {
  await server.stop(true)
  f.cleanup()
})

const run = (args: string[]) => f.kit(args, { env: { KIT_REGISTRY: `http://localhost:${server.port}` } })

describe('kit agents upgrade self-upgrade', () => {
  test('--json without --yes reports the release and upgrades nothing', async () => {
    const r = await run(['agents', 'upgrade', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({
      ok: true,
      action: 'upgrade-available',
      from: pkg.version,
      latest: '9.9.9',
    })
    expect(f.calls()).toEqual([])
  })

  test('in CI without --yes it names the release and the commands, and upgrades nothing', async () => {
    const r = await run(['agents', 'upgrade'])
    expect(r.code).toBe(0)
    expect(r.stderr + r.stdout).toContain('kit agents upgrade --yes')
    expect(f.calls()).toEqual([])
  })

  test('--dry-run still only prints the plan', async () => {
    const r = await run(['agents', 'upgrade', '--dry-run', '--json'])
    expect(JSON.parse(r.stdout)).toEqual({ ok: true, action: 'self-upgrade', from: pkg.version, to: null })
  })
})
