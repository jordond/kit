import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

// The override fixture has a repo command (.kit/commands/test.ts) and declares no target.
let fx: Fixture
const env = () => ({ KIT_CACHE_DIR: join(fx.dir, '.cache'), KIT_NO_UPDATE_CHECK: '1' })
const kit = (args: string[]) => fx.kit(args, { env: env() })
const summary = () => fx.calls().map((c) => `${c.cwd} ${c.bin} ${c.argv.join(' ')}`.trim())

/** The tools as `bun install` in `.kit/` leaves them. */
function install(...bins: string[]) {
  mkdirSync(join(fx.dir, '.kit/node_modules/.bin'), { recursive: true })
  writeFileSync(join(fx.dir, '.kit/package.json'), '{ "private": true }\n')
  for (const bin of bins) {
    symlinkSync(join(fx.dir, '.fakebin', bin), join(fx.dir, '.kit/node_modules/.bin', bin))
  }
}

beforeEach(() => {
  fx = fixture('override', ['tsc', 'vp', 'noisy-test'])
})
afterEach(() => fx.cleanup())

describe('the built-in kit target', () => {
  test('kit check kit: vp lint and fmt with the preset, tsc with the base', async () => {
    install('tsc', 'vp')
    const r = await kit(['check', 'kit'])
    expect(r.stderr).toContain('check passed')
    expect(r.code).toBe(0)
    const calls = fx.calls()
    expect(
      calls.map((c) => `${c.cwd} ${c.bin} ${c.argv.slice(0, c.bin === 'vp' ? 2 : 1).join(' ')}`),
    ).toEqual(['./.kit vp lint -c', './.kit vp fmt --check', './.kit tsc --noEmit'])
    expect(calls[0]!.argv[2]).toMatch(/(dist\/vite\.js|src\/vite\.ts)$/)
    expect(calls[0]!.argv.slice(3, 4)).toEqual(['--tsconfig'])
    expect(calls[2]!.argv[1]).toBe('-p')
    expect(calls[2]!.argv[2]).toStartWith(join(fx.dir, '.cache/tsconfig'))
  })

  test('with .kit/tsconfig.json and .kit/vite.config.ts the tools read the repo files', async () => {
    install('tsc', 'vp')
    writeFileSync(join(fx.dir, '.kit/tsconfig.json'), '{ "extends": "@jordond/kit/tsconfig.json" }\n')
    writeFileSync(join(fx.dir, '.kit/vite.config.ts'), 'export default {}\n')
    expect((await kit(['check', 'kit'])).code).toBe(0)
    expect(summary()).toEqual([
      './.kit vp lint',
      './.kit vp fmt --check',
      './.kit tsc --noEmit -p tsconfig.json',
    ])
    expect((await kit(['format', 'kit'])).code).toBe(0)
    expect(summary().at(-1)).toBe('./.kit vp fmt')
  })

  test('a failing tool fails the check', async () => {
    install('tsc', 'vp')
    fx.fail('tsc', 2, 'commands/test.ts(1,1): error TS2322')
    const r = await kit(['check', 'kit'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('kit › tsc --noEmit')
  })

  test('an unnamed check includes it, and --dry-run --json lists it', async () => {
    install('tsc', 'vp')
    writeFileSync(join(fx.dir, '.kit/tsconfig.json'), '{ "extends": "@jordond/kit/tsconfig.json" }\n')
    const r = await kit(['check', '--dry-run', '--json'])
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.stdout) as {
      plan: { target: string; commands: { cmd: string[]; cwd: string }[] }[]
    }
    const group = doc.plan.find((g) => g.target === 'kit')
    expect(group?.commands.map((c) => c.cwd)).toEqual(['.kit', '.kit', '.kit'])
    expect(group?.commands.at(-1)?.cmd.slice(1)).toEqual(['--noEmit', '-p', 'tsconfig.json'])
  })

  test('kit test kit runs bun test in .kit/ when there is a test file', async () => {
    mkdirSync(join(fx.dir, '.kit/test'))
    writeFileSync(
      join(fx.dir, '.kit/test/smoke.test.ts'),
      "import { expect, test } from 'bun:test'\n\ntest('runs', () => expect(1).toBe(1))\n",
    )
    const r = await kit(['test', 'kit', '--dry-run', '--json'])
    expect(r.code).toBe(0)
    const doc = JSON.parse(r.stdout) as {
      plan: { target: string; commands: { cmd: string[]; cwd: string }[] }[]
    }
    expect(doc.plan.find((g) => g.target === 'kit')?.commands).toEqual([
      { cmd: ['bun', 'test'], cwd: '.kit' },
    ])
  })

  test('without the tools: named, it says what to install; unnamed, it stays out of the way', async () => {
    // The fixture helper also links its fakes into the root node_modules: start without the tools.
    fx.cleanup()
    fx = fixture('override', ['noisy-test'])
    install()
    const named = await kit(['check', 'kit'])
    expect(named.code).toBe(0)
    expect(named.stderr).toContain('typescript and vite-plus not installed')
    expect(named.stderr).toContain('cd .kit && bun add -d typescript vite-plus @types/bun')
    const all = await kit(['check'])
    expect(all.code).toBe(0)
    expect(all.stderr).not.toContain('not installed')
    expect(summary()).toEqual([])
  })

  test('a target the repo declares under the name replaces it', async () => {
    install('tsc', 'vp')
    writeFileSync(
      join(fx.dir, 'kit.config.ts'),
      "export default { name: 'Override', targets: { kit: { kind: 'custom', dir: '.kit', typecheck: 'tsc --mine' } } }\n",
    )
    expect((await kit(['check', 'kit'])).code).toBe(0)
    expect(summary()).toEqual(['./.kit tsc --mine'])
  })

  test('kit doctor reports the .kit code and a tsconfig that only repeats the defaults', async () => {
    install('tsc', 'vp')
    type Doc = { checks: { id: string; status: string; detail?: string; fix?: { description: string } }[] }
    const check = async () =>
      (JSON.parse((await kit(['doctor', '--json'])).stdout) as Doc).checks.find((c) => c.id === 'kit-dir')
    expect(await check()).toMatchObject({ status: 'ok', detail: 'checked by the built-in `kit` target' })
    writeFileSync(
      join(fx.dir, '.kit/tsconfig.json'),
      '{ "compilerOptions": { "strict": true, "types": ["bun"], "noEmit": true }, "include": ["commands"] }\n',
    )
    expect(await check()).toMatchObject({
      status: 'warn',
      detail: ".kit/tsconfig.json only repeats kit's defaults",
      fix: { description: 'rewrite .kit/tsconfig.json to extend @jordond/kit/tsconfig.json' },
    })
    writeFileSync(
      join(fx.dir, '.kit/vite.config.ts'),
      "export default { fmt: { printWidth: 120, singleQuote: true, semi: false, trailingComma: 'all' } }\n",
    )
    expect((await check())?.detail).toContain(".kit/vite.config.ts only repeats kit's preset")
  })
})
