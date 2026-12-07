import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

// override/.kit/commands/test.ts replaces `kit test` and calls the built-in with a `mute` regex.
let fx: Fixture

const NOISE =
  'ld: warning: (arm64) /Users/distiller/project/kn-core/build/libkn.a(a.o) was built with -gmodules, but the module cache is missing'

beforeEach(() => {
  fx = fixture('override', ['noisy-test'])
  fx.script('noisy-test', `echo '${NOISE}'\necho 'real failure: expected 2, got 3'\nexit "\${EXIT:-0}"`)
})
afterEach(() => fx.cleanup())

test('ctx.builtin runs the replaced built-in and drops muted lines', async () => {
  const r = await fx.kit(['test'])
  expect(r.code).toBe(0)
  expect(r.stderr).toContain('wrapped')
  expect(r.stderr).toContain('real failure: expected 2, got 3')
  expect(r.stderr).not.toContain('distiller')
  expect(r.stderr).toContain('test passed')
})

test('muted lines stay out of the failure report and --json too', async () => {
  const r = await fx.kit(['test', '--json'], { env: { EXIT: '1' } })
  expect(r.code).toBe(1)
  const doc = JSON.parse(r.stdout)
  expect(doc).toMatchObject({ verb: 'test', ok: false })
  expect(doc.steps[0].output).toBe('real failure: expected 2, got 3')
})

test('help shows the override in the built-in place', async () => {
  const r = await fx.kit(['--help'])
  expect(r.stdout).toContain('linker noise muted')
})

const report = (cwd: string) => `import { defineCommand } from '@jordond/kit'
export default defineCommand({
  description: 'Report the working directory',
  ${cwd}
  async run(ctx) {
    console.log(JSON.stringify({ cwd: process.cwd(), caller: ctx.callerCwd, init: process.env.INIT_CWD ?? null }))
    await ctx.builtin('test')
  },
})
`

describe('cwd', () => {
  const real = (p: string) => realpathSync(p)
  beforeEach(() => {
    mkdirSync(join(fx.dir, 'sub/deep'), { recursive: true })
    writeFileSync(join(fx.dir, '.kit/commands/at-root.ts'), report("cwd: 'root',"))
    writeFileSync(join(fx.dir, '.kit/commands/at-caller.ts'), report(''))
  })

  test("cwd: 'root' runs in the repo root and exposes the caller", async () => {
    const r = await fx.kit(['at-root'], { cwd: 'sub/deep' })
    expect(r.code).toBe(0)
    const out = JSON.parse(r.stdout.trim().split('\n')[0] as string)
    expect(real(out.cwd)).toBe(real(fx.dir))
    expect(real(out.caller)).toBe(real(join(fx.dir, 'sub/deep')))
    expect(real(out.init)).toBe(real(out.caller))
  })

  test('the default keeps the invoker’s directory', async () => {
    const r = await fx.kit(['at-caller'], { cwd: 'sub/deep' })
    expect(r.code).toBe(0)
    const out = JSON.parse(r.stdout.trim().split('\n')[0] as string)
    expect(real(out.cwd)).toBe(real(join(fx.dir, 'sub/deep')))
    expect(real(out.caller)).toBe(real(out.cwd))
  })
})

describe('reserved flags', () => {
  const cmd = (extra: string) => `import { defineCommand } from '@jordond/kit'
export default defineCommand({
  description: 'Declares a reserved flag',
  ${extra}
  run() {},
})
`
  test('a repo command declaring --version exits 2 naming the file', async () => {
    writeFileSync(join(fx.dir, '.kit/commands/clash.ts'), cmd("args: { version: { type: 'string' } },"))
    const r = await fx.kit(['clash'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('.kit/commands/clash.ts declares --version')
  })

  test('a passthrough command loads', async () => {
    writeFileSync(
      join(fx.dir, '.kit/commands/pass.ts'),
      cmd("passthrough: true,\n  args: { version: { type: 'string' } },"),
    )
    const r = await fx.kit(['pass'])
    expect(r.code).toBe(0)
  })
})
