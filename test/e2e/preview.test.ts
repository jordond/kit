import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

let fx: Fixture
beforeEach(() => {
  fx = fixture('bun-workers', ['prep', 'fake-gradlew', 'astro', 'wrangler'])
})
afterEach(() => fx.cleanup())

describe('preview', () => {
  test('runs the preview script of one target, extra args after --', async () => {
    const r = await fx.kit(['preview', 'web', '--', '--port', '9'])
    expect(r.code).toBe(0)
    expect(fx.calls().map((c) => `${c.cwd} ${c.bin} ${c.argv.join(' ')}`.trim())).toEqual([
      './apps/web astro preview --port 9',
    ])
  })

  test('--dry-run --json plans it and runs nothing', async () => {
    const r = await fx.kit(['preview', 'web', '--dry-run', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).plan.at(-1)).toEqual({ cmd: ['bun', 'run', 'preview'], cwd: 'apps/web' })
    expect(fx.calls()).toEqual([])
  })

  test('no preview script: a usage error with the fix', async () => {
    const r = await fx.kit(['preview', 'api'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('has no preview script')
    expect(r.stderr).toContain('apps/api/package.json')
  })

  test('a gradle target, no target, two targets and an unknown one are usage errors', async () => {
    for (const args of [['client'], [], ['web', 'api'], ['wbe']]) {
      const r = await fx.kit(['preview', ...args])
      expect(r.code).toBe(2)
    }
    expect((await fx.kit(['preview', 'wbe'])).stderr).toContain('Did you mean "web"?')
    expect(fx.calls()).toEqual([])
  })

  test('a repo command named preview needs override: true, and the error says so', async () => {
    mkdirSync(join(fx.dir, '.kit/commands'), { recursive: true })
    writeFileSync(
      join(fx.dir, '.kit/commands/preview.ts'),
      "import { defineCommand } from '@jordond/kit'\nexport default defineCommand({ description: 'x', async run() {} })\n",
    )
    const r = await fx.kit(['preview', 'web'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('conflicts with built-in `kit preview`')
    expect(r.stderr).toContain('override: true')
  })
})
