import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

let fx: Fixture

const BODY = 'console.log(JSON.stringify({ args: ctx.args, positionals: ctx.positionals, rest: ctx.rest }))'
const cmd = (args: string) => `import { defineCommand } from '@jordond/kit'
export default defineCommand({
  description: 'Probe',
  args: { ${args} },
  async run(ctx) { ${BODY} },
})
`
const put = (path: string, src: string) => {
  const file = join(fx.dir, '.kit/commands', path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, src)
}

beforeEach(() => {
  fx = fixture('override', ['noisy-test'])
  put(
    'rc/history.ts',
    cmd(
      "remote: { type: 'boolean', description: 'Remote' }, short: { type: 'boolean', short: 's' }, on: { type: 'boolean', default: true }",
    ),
  )
  put('rc/get.ts', cmd(''))
  put('zz.ts', cmd("coords: { type: 'positional', description: 'Coordinates' }, lat: { type: 'number' }"))
  put('zzprobe.ts', cmd("doc: { type: 'positional' }"))
  put('zzmulti.ts', cmd("docs: { type: 'positional', multiple: true }"))
  put(
    'zzopt.ts',
    cmd("region: { type: 'positional', required: false }, targets: { type: 'positional', multiple: true }"),
  )
})
afterEach(() => fx.cleanup())

test('an undeclared flag is a usage error with a suggestion', async () => {
  const r = await fx.kit(['rc', 'history', '--remot'])
  expect(r.code).toBe(2)
  expect(r.stderr).toContain('Unknown flag --remot')
  expect(r.stderr).toContain('Did you mean --remote?')
  expect(r.stderr).toContain('kit rc history --help')
})

test('built-ins reject undeclared flags too', async () => {
  const r = await fx.kit(['doctor', '--bogus'])
  expect(r.code).toBe(2)
  expect(r.stderr).toContain('Unknown flag --bogus')
})

test('--json failure is one JSON document', async () => {
  const r = await fx.kit(['rc', 'history', '--bogus', '--json'])
  expect(r.code).toBe(2)
  expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, exitCode: 2 })
})

test('declared flags, shorts, negations, globals and -- tokens are accepted', async () => {
  const r = await fx.kit([
    'rc',
    'history',
    '--remote',
    '-s',
    '--no-on',
    '--json',
    '-y',
    '--',
    '--whatever',
    '-x',
  ])
  expect(r.code).toBe(0)
  expect(r.stdout).toContain('"rest":["--whatever","-x"]')
  expect((await fx.kit(['rc', 'history', '-z'])).code).toBe(2)
  expect((await fx.kit(['rc', 'history', '--help'])).code).toBe(0)
  expect((await fx.kit(['rc', 'history', '--version'])).code).toBe(0)
})

test('extra positionals are a usage error naming the first extra', async () => {
  const r = await fx.kit(['zzprobe', 'a', 'extra', 'more'])
  expect(r.code).toBe(2)
  expect(r.stderr).toContain('Unexpected argument "extra"')
  expect((await fx.kit(['zzprobe', 'a'])).code).toBe(0)
  expect((await fx.kit(['zzmulti', 'a', 'b', 'c'])).code).toBe(0)
})

test('a command with no positional keeps free-form positionals', async () => {
  const r = await fx.kit(['rc', 'get', 'x', 'y'])
  expect(r.code).toBe(0)
  expect(r.stdout).toContain('"positionals":["x","y"]')
})

test('negative numbers are values', async () => {
  let r = await fx.kit(['zz', '-33.8,151'])
  expect(r.code).toBe(0)
  expect(JSON.parse(r.stdout).args.coords).toBe('-33.8,151')
  r = await fx.kit(['zz', 'a', '--lat', '-33.8'])
  expect(JSON.parse(r.stdout).args).toMatchObject({ coords: 'a', lat: -33.8 })
  r = await fx.kit(['zz', 'a', '--lat=-33.8'])
  expect(JSON.parse(r.stdout).args.lat).toBe(-33.8)
  r = await fx.kit(['zz', 'a', '--', '-33.8'])
  expect(JSON.parse(r.stdout)).toMatchObject({ rest: ['-33.8'] })
  expect(JSON.parse(r.stdout).args.coords).toBe('a')
  expect((await fx.kit(['zz', '-x'])).code).toBe(2)
})

test('help marks optional and repeated positionals', async () => {
  const r = await fx.kit(['zzopt', '--help'])
  expect(r.stdout).toContain('kit zzopt [region] [targets…] [options]')
})

test('a group directory without a command lists its subcommands', async () => {
  const r = await fx.kit(['--help'])
  expect(r.stdout).toMatch(/rc\s+get, history/)
})
