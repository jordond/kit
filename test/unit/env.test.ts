import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { configSchema, type KitConfig } from '../../src/config/schema'
import { applyInit, fillEnv, planFill, planInit, setKey } from '../../src/lib/env/init'
import { type Destination, executePush, GITHUB, type ListResult, planPush } from '../../src/lib/env/push'
import {
  checkOutputs,
  diffKeys,
  GENERATED_BANNER,
  outputs,
  parseDotenv,
  render,
  writeOutputs,
} from '../../src/lib/env/render'
import { parseProperties } from '../../src/lib/env/properties'
import { describeSchema, implicitSchema } from '../../src/lib/env/schema'
import { redact, resetSecrets } from '../../src/lib/secrets'

afterEach(() => resetSecrets())

const schema = describeSchema(
  z.object({
    INTERNAL_ADMIN_SECRET: z.string().min(32, 'must be at least 32 characters'),
    PUBLIC_BASE_URL: z.url('must be a valid URL').meta({ secret: false, description: 'edge URL' }),
    CAP: z.string().regex(/^\d+$/, 'must be numeric').default('0').meta({ secret: false }),
    OPTIONAL_KEY: z.string().meta({ description: 'dormant' }).optional(),
    ARCHIVE: z.enum(['true', 'false']).default('false'),
  }),
)

const VALID = { INTERNAL_ADMIN_SECRET: 'a'.repeat(32), PUBLIC_BASE_URL: 'https://edge.example.com' }

const config: KitConfig = configSchema.parse({
  name: 'T',
  env: {
    outputs: {
      'edge/.dev.vars': { pick: ['INTERNAL_ADMIN_SECRET', 'PUBLIC_BASE_URL', 'CAP', 'OPTIONAL_KEY'] },
      'admin/.dev.vars': { rename: { X_INTERNAL_SECRET: 'INTERNAL_ADMIN_SECRET' } },
      'all/.dev.vars': {},
    },
    workerSecrets: { edge: ['INTERNAL_ADMIN_SECRET'] },
    githubSecrets: ['DEPLOY_TOKEN'],
  },
  targets: { edge: { kind: 'worker', dir: 'edge' } },
})

let dirs: string[] = []
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'kit-env-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  dirs = []
})

describe('describeSchema', () => {
  test('reads secret, required and description from meta through wrappers', () => {
    expect(schema.keys).toEqual([
      { name: 'INTERNAL_ADMIN_SECRET', secret: true, required: true },
      { name: 'PUBLIC_BASE_URL', secret: false, required: true, description: 'edge URL' },
      { name: 'CAP', secret: false, required: false },
      { name: 'OPTIONAL_KEY', secret: true, required: false, description: 'dormant' },
      { name: 'ARCHIVE', secret: true, required: false },
    ])
  })

  test('reads .describe() as the description', () => {
    expect(describeSchema(z.object({ A: z.string().describe('hi') })).keys[0]?.description).toBe('hi')
  })

  test('rejects a non-object', () => {
    expect(() => describeSchema(z.string())).toThrow(expect.objectContaining({ exitCode: 3 }))
  })
})

describe('validate', () => {
  test('valid env applies defaults and keeps passthrough keys', () => {
    const { values, issues } = schema.validate({ ...VALID, EXTRA: 'x' })
    expect(issues).toEqual([])
    expect(values.CAP).toBe('0')
    expect(values.ARCHIVE).toBe('false')
    expect(values.EXTRA).toBe('x')
  })

  test.each([
    [{ INTERNAL_ADMIN_SECRET: '' }, 'INTERNAL_ADMIN_SECRET'],
    [{ INTERNAL_ADMIN_SECRET: 'short' }, 'INTERNAL_ADMIN_SECRET'],
    [{ PUBLIC_BASE_URL: 'not a url' }, 'PUBLIC_BASE_URL'],
    [{ CAP: 'fifty' }, 'CAP'],
    [{ ARCHIVE: 'yes' }, 'ARCHIVE'],
  ])('rejects %p', (override, key) => {
    const { issues } = schema.validate({ ...VALID, ...override })
    expect(issues.map((i) => i.key)).toContain(key)
  })

  test('registers secret values for redaction, not plain ones', () => {
    schema.validate(VALID)
    expect(redact(`x ${VALID.INTERNAL_ADMIN_SECRET} ${VALID.PUBLIC_BASE_URL}`)).toBe(
      `x *** ${VALID.PUBLIC_BASE_URL}`,
    )
  })

  test('implicit schema: referenced keys, optional, secret', () => {
    const s = implicitSchema(config)
    expect(s.keys.map((k) => k.name)).toEqual([
      'INTERNAL_ADMIN_SECRET',
      'PUBLIC_BASE_URL',
      'CAP',
      'OPTIONAL_KEY',
      'DEPLOY_TOKEN',
    ])
    expect(s.validate({}).issues).toEqual([])
  })
})

describe('render', () => {
  const [edge, admin, all] = outputs(config, schema)
  const { values } = schema.validate({ ...VALID, OTHER: 'nope' })

  test('pick: banner, picked keys, blank as a commented placeholder', () => {
    const out = render(edge!, values)
    expect(out.startsWith(GENERATED_BANNER)).toBe(true)
    expect(out).toContain(`INTERNAL_ADMIN_SECRET=${'a'.repeat(32)}\n`)
    expect(out).toContain('CAP=0\n')
    expect(out).toContain('# OPTIONAL_KEY=\n')
    expect(out).not.toContain('OTHER')
    expect(out.endsWith('\n')).toBe(true)
  })

  test('rename binds a source key under another name, and nothing else', () => {
    const out = render(admin!, values)
    expect(out).toContain(`X_INTERNAL_SECRET=${'a'.repeat(32)}\n`)
    expect(out).not.toContain('INTERNAL_ADMIN_SECRET=')
    expect(out).not.toContain('PUBLIC_BASE_URL')
  })

  test('neither: every schema key', () => {
    expect(all!.lines.map((l) => l.name)).toEqual(schema.keys.map((k) => k.name))
  })

  test('vars: static local-only lines first, written as-is even when empty, never read from .env', () => {
    const c = configSchema.parse({
      name: 'T',
      env: { outputs: { 'a/.dev.vars': { vars: { ENVIRONMENT: 'dev', AUD: '' }, pick: ['CAP'] } } },
    })
    const [o] = outputs(c, schema)
    const out = render(o!, { ...values, ENVIRONMENT: 'prod' })
    expect(out).toBe(`${GENERATED_BANNER}ENVIRONMENT=dev\nAUD=\nCAP=0\n`)
  })

  test('multi-line values are quoted so dotenv keeps every line', () => {
    expect(render({ path: 'x', lines: [{ name: 'PEM', source: 'PEM' }] }, { PEM: 'a\nb' })).toContain(
      'PEM="a\\nb"\n',
    )
  })
})

describe('diffKeys / parseDotenv', () => {
  test('names added, updated and removed', () => {
    expect(diffKeys('A=1\nB=2\n# C=\n', 'A=1\nB=3\nD=4\n')).toEqual({
      added: ['D'],
      updated: ['B'],
      removed: ['C'],
    })
    expect(parseDotenv('export A="q"\n# comment\n# B=\n', 'vars')).toEqual({ A: 'q', B: '' })
  })
})

describe('writeOutputs / checkOutputs', () => {
  const list = outputs(config, schema).slice(0, 2)
  const values = schema.validate(VALID).values

  test('writes absent files at 0600, then is idempotent', () => {
    const root = tmp()
    const first = writeOutputs(root, list, values)
    expect(first.every((r) => r.changed)).toBe(true)
    expect(first[0]?.added).toContain('INTERNAL_ADMIN_SECRET')
    expect(statSync(join(root, 'edge/.dev.vars')).mode & 0o777).toBe(0o600)
    expect(writeOutputs(root, list, values).every((r) => !r.changed)).toBe(true)
  })

  test('rewrites when content differs and names the changed key', () => {
    const root = tmp()
    writeOutputs(root, list, values)
    const next = schema.validate({ ...VALID, PUBLIC_BASE_URL: 'https://other.example.com' }).values
    const r = writeOutputs(root, list, next)
    expect(r[0]).toMatchObject({ changed: true, updated: ['PUBLIC_BASE_URL'] })
    expect(readFileSync(join(root, 'edge/.dev.vars'), 'utf8')).toContain('https://other.example.com')
  })

  test('dry run writes nothing', () => {
    const root = tmp()
    expect(writeOutputs(root, list, values, true).every((r) => r.changed)).toBe(true)
    expect(existsSync(join(root, 'edge/.dev.vars'))).toBe(false)
  })

  test('check: missing, stale, then clean', () => {
    const root = tmp()
    expect(checkOutputs(root, list, values).map((d) => d.reason)).toEqual(['missing', 'missing'])
    writeOutputs(root, list, values)
    writeFileSync(join(root, 'edge/.dev.vars'), 'tampered\n')
    expect(checkOutputs(root, list, values)).toEqual([
      expect.objectContaining({ path: 'edge/.dev.vars', reason: 'stale' }),
    ])
    writeOutputs(root, list, values)
    expect(checkOutputs(root, list, values)).toEqual([])
  })
})

describe('push', () => {
  const KEY = 'CLOUDFLARE_API_TOKEN'

  function dest(
    opts: { list?: ListResult; fail?: string; keys?: string[]; optional?: string[] } = {},
  ): Destination & { pushed: [string, string][] } {
    const pushed: [string, string][] = []
    return {
      name: GITHUB,
      keys: opts.keys ?? [KEY],
      ...(opts.optional ? { optional: opts.optional } : {}),
      pushed,
      list: async () => opts.list ?? { ok: true, names: [] },
      put: async (key, value) => {
        pushed.push([key, value])
        return key === opts.fail ? { code: 1, output: 'boom' } : { code: 0, output: '' }
      },
    }
  }

  test('pushes a new secret', async () => {
    const d = dest()
    const plan = await planPush(d, { [KEY]: 'v' })
    expect(plan.items).toEqual([{ key: KEY, status: 'new' }])
    expect(await executePush([plan], { [KEY]: 'v' })).toEqual([
      { destination: GITHUB, key: KEY, status: 'pushed' },
    ])
    expect(d.pushed).toEqual([[KEY, 'v']])
  })

  test('skips a key that is empty in .env', async () => {
    const d = dest()
    const out = await executePush([await planPush(d, { [KEY]: '' })], { [KEY]: '' })
    expect(d.pushed).toEqual([])
    expect(out[0]?.status).toBe('skipped-empty')
  })

  test('an optional key with no value is skipped-optional; a required one stays skipped-empty', async () => {
    const d = dest({ keys: [KEY, 'OPT'], optional: ['OPT'] })
    const plan = await planPush(d, { [KEY]: '' })
    expect(plan.items).toEqual([
      { key: KEY, status: 'skipped-empty' },
      { key: 'OPT', status: 'skipped-optional' },
    ])
    const out = await executePush([plan], {})
    expect(out.map((o) => o.status)).toEqual(['skipped-empty', 'skipped-optional'])
    expect(d.pushed).toEqual([])
  })

  test('an optional key with a value is pushed like any other', async () => {
    const d = dest({ keys: ['OPT'], optional: ['OPT'] })
    const plan = await planPush(d, { OPT: 'v' })
    expect(plan.items).toEqual([{ key: 'OPT', status: 'new' }])
  })

  test('marks an already-set secret as an overwrite', async () => {
    const plan = await planPush(dest({ list: { ok: true, names: [KEY] } }), { [KEY]: 'v' })
    expect(plan.items[0]?.status).toBe('overwrite')
  })

  test('list failure: every key list-failed and nothing pushed, unless proceeding', async () => {
    const list = { ok: false, names: [], error: 'gh: not authenticated' }
    const d = dest({ list })
    const plan = await planPush(d, { [KEY]: 'v' })
    expect(plan.listError).toBe('gh: not authenticated')
    expect(plan.items.every((i) => i.status === 'list-failed')).toBe(true)
    await executePush([plan], { [KEY]: 'v' })
    expect(d.pushed).toEqual([])

    const forced = await planPush(d, { [KEY]: 'v' }, { proceedOnListFailure: true })
    expect(forced.items[0]?.status).toBe('unknown')
    expect((await executePush([forced], { [KEY]: 'v' }))[0]?.status).toBe('pushed')
  })

  test('stops at the first failure with redacted output; later keys are not run', async () => {
    const values = { A: 'value-a', B: 'value-b' }
    const d = dest({ keys: ['A', 'B'], fail: 'A' })
    const out = await executePush([await planPush(d, values)], values)
    expect(out).toEqual([
      { destination: GITHUB, key: 'A', status: 'failed', output: 'boom' },
      { destination: GITHUB, key: 'B', status: 'not-run' },
    ])
    expect(d.pushed.map(([k]) => k)).toEqual(['A'])
  })
})

describe('init', () => {
  test('setKey replaces in place, keeps comments, appends new keys', () => {
    expect(setKey('# c\nA=1\nB=2\n', 'A', 'x')).toBe('# c\nA=x\nB=2\n')
    expect(setKey('A=1\n', 'C', '3')).toBe('A=1\nC=3\n')
    expect(setKey('# A=old\n', 'A', 'n')).toBe('# A=old\nA=n\n')
  })

  test('creates .env from the example and asks for required keys that are empty or placeholders', () => {
    const root = tmp()
    writeFileSync(join(root, '.env.example'), 'INTERNAL_ADMIN_SECRET=replace-me\nPUBLIC_BASE_URL=\n')
    const plan = planInit(root, schema)
    expect(plan.created).toBe(true)
    expect(plan.ask.map((k) => k.name)).toEqual(['INTERNAL_ADMIN_SECRET', 'PUBLIC_BASE_URL'])
    const parsed = applyInit(root, plan, {
      INTERNAL_ADMIN_SECRET: 's'.repeat(32),
      PUBLIC_BASE_URL: 'https://x.y',
    })
    expect(parsed.INTERNAL_ADMIN_SECRET).toBe('s'.repeat(32))
    expect(statSync(join(root, '.env')).mode & 0o777).toBe(0o600)
    expect(planInit(root, schema).ask).toEqual([])
  })

  test('backfills keys the example gained, never asks for optional keys', () => {
    const root = tmp()
    writeFileSync(join(root, '.env.example'), 'INTERNAL_ADMIN_SECRET=\nOPTIONAL_KEY=\nNEW_KEY=default\n')
    writeFileSync(
      join(root, '.env'),
      `INTERNAL_ADMIN_SECRET=${'a'.repeat(32)}\nPUBLIC_BASE_URL=https://x.y\n`,
    )
    const plan = planInit(root, schema)
    expect(plan.created).toBe(false)
    expect(plan.backfilled).toEqual(['OPTIONAL_KEY', 'NEW_KEY'])
    expect(plan.ask).toEqual([])
    expect(applyInit(root, plan, {}).NEW_KEY).toBe('default')
  })
})

describe('kit env (fill)', () => {
  test('appends only the missing keys with the example value; set lines and comments stay', () => {
    const example = '# api\nA=replace-me\nB=default\nC=\n'
    const plan = planFill(example, '# mine\nA=secret\n')
    expect(plan).toEqual({ created: false, added: ['B', 'C'], text: '# mine\nA=secret\nB=default\nC=\n' })
    expect(planFill(example, plan.text).added).toEqual([])
  })

  test('a commented-out key in .env counts as missing, like kit doctor', () => {
    expect(planFill('A=x\n', '# A=\n').text).toBe('# A=\nA=x\n')
  })

  test('a missing .env is a copy of the example; no example: undefined', () => {
    const root = tmp()
    expect(fillEnv(root)).toBeUndefined()
    writeFileSync(join(root, '.env.example'), 'A=1\nB=')
    expect(fillEnv(root, true)?.created).toBe(true)
    expect(existsSync(join(root, '.env'))).toBe(false)
    expect(fillEnv(root)?.created).toBe(true)
    expect(readFileSync(join(root, '.env'), 'utf8')).toBe('A=1\nB=\n')
    expect(statSync(join(root, '.env')).mode & 0o777).toBe(0o600)
    expect(fillEnv(root)).toEqual({ created: false, added: [], text: 'A=1\nB=\n' })
  })
})

describe('dotenv values', () => {
  test('inline comments are not part of the value; a # inside quotes is', async () => {
    const { parseDotenv } = await import('../../src/lib/env/render')
    expect(
      parseDotenv(
        [
          'A=plain # note',
          'B="quoted # kept" # note',
          "C='single' # note",
          'D=no#space',
          'E="a"b"',
          'F=',
          'G=value   ',
        ].join('\n'),
        'env',
      ),
    ).toEqual({ A: 'plain', B: 'quoted # kept', C: 'single', D: 'no#space', E: 'a"b', F: '', G: 'value' })
  })
})

describe('base64 outputs', () => {
  const FILE = 'app/google-services.json'
  const bytes = new Uint8Array([0, 255, 10, 123, 34, 200])
  const b64 = Buffer.from(bytes).toString('base64')
  const cfg = (o: Record<string, unknown> = { base64: 'GS_JSON' }) =>
    configSchema.parse({ name: 'T', env: { outputs: { [FILE]: o } } })
  const list = () => outputs(cfg(), implicitSchema(cfg()))

  test('writes the decoded bytes at 0600, then is idempotent and dry-run writes nothing', () => {
    const root = tmp()
    expect(writeOutputs(root, list(), { GS_JSON: b64 }, true)[0]?.changed).toBe(true)
    expect(existsSync(join(root, FILE))).toBe(false)
    const [r] = writeOutputs(root, list(), { GS_JSON: b64 })
    expect(r).toEqual({ path: FILE, changed: true, added: [], updated: [], removed: [] })
    expect(new Uint8Array(readFileSync(join(root, FILE)))).toEqual(bytes)
    expect(statSync(join(root, FILE)).mode & 0o777).toBe(0o600)
    expect(writeOutputs(root, list(), { GS_JSON: `${b64.slice(0, 4)}\n${b64.slice(4)}` })[0]?.changed).toBe(
      false,
    )
  })

  test('no value leaves an existing file alone and reports skipped', () => {
    const root = tmp()
    writeOutputs(root, list(), { GS_JSON: b64 })
    for (const values of [{}, { GS_JSON: '' }]) {
      expect(writeOutputs(root, list(), values)[0]).toEqual({
        path: FILE,
        changed: false,
        skipped: true,
        added: [],
        updated: [],
        removed: [],
      })
    }
    expect(new Uint8Array(readFileSync(join(root, FILE)))).toEqual(bytes)
    expect(checkOutputs(root, list(), {})).toEqual([])
  })

  test('invalid base64 throws exit 3 naming the key and path, never the value', () => {
    const root = tmp()
    for (const bad of ['not base64 !!', 'abc', '====', 'QUJD=QUJD']) {
      let err: unknown
      try {
        writeOutputs(root, list(), { GS_JSON: bad })
      } catch (e) {
        err = e
      }
      expect(err).toMatchObject({ exitCode: 3 })
      const text = `${(err as Error).message} ${(err as { hint?: string }).hint ?? ''}`
      expect(text).toContain('GS_JSON is not valid base64')
      expect(text).toContain(FILE)
      expect(text).not.toContain(bad)
    }
    expect(existsSync(join(root, FILE))).toBe(false)
  })

  test('check: missing, stale, then clean; errors stay value-free', () => {
    const root = tmp()
    expect(checkOutputs(root, list(), { GS_JSON: b64 })).toEqual([
      { path: FILE, reason: 'missing', added: [], updated: [], removed: [] },
    ])
    writeOutputs(root, list(), { GS_JSON: b64 })
    writeFileSync(join(root, FILE), 'tampered')
    expect(checkOutputs(root, list(), { GS_JSON: b64 })[0]).toMatchObject({ path: FILE, reason: 'stale' })
    writeOutputs(root, list(), { GS_JSON: b64 })
    expect(checkOutputs(root, list(), { GS_JSON: b64 })).toEqual([])
  })

  test('the implicit schema declares the key; config rejects base64 with other fields', () => {
    expect(implicitSchema(cfg()).keys.map((k) => k.name)).toEqual(['GS_JSON'])
    for (const extra of [
      { pick: ['A'] },
      { rename: { A: 'B' } },
      { vars: { A: '1' } },
      { format: 'dotenv' },
    ]) {
      const r = configSchema.safeParse({
        name: 'T',
        env: { outputs: { [FILE]: { base64: 'GS_JSON', ...extra } } },
      })
      expect(r.success).toBe(false)
      expect(JSON.stringify(r.error?.issues)).toContain('`base64` takes no pick, rename, vars or format')
    }
  })
})

describe('properties outputs', () => {
  const tricky = {
    A: 'a#b',
    B: ' lead',
    C: 'C:\\x',
    D: 'caf\u00e9',
    E: 'line1\nline2',
    F: 'say "hi" = x: y!',
  }
  const cfg = (path: string, o: Record<string, unknown> = {}) =>
    configSchema.parse({ name: 'T', env: { outputs: { [path]: { pick: Object.keys(tricky), ...o } } } })
  const first = (path: string, o?: Record<string, unknown>) => {
    const c = cfg(path, o)
    return outputs(c, implicitSchema(c))[0]!
  }

  test('values round-trip through parseProperties with no quoting', () => {
    const out = render(first('app-env.properties'), tricky)
    expect(out).toContain('A=a#b\n')
    expect(out).toContain('B=\\ lead\n')
    expect(out).toContain('C=C:\\\\x\n')
    expect(out).toContain('D=caf\\u00e9\n')
    expect(out).toContain('E=line1\\nline2\n')
    expect(out).toContain('F=say "hi" = x: y!\n')
    expect(parseProperties(out)).toEqual(tricky)
    expect(diffKeys(null, out, 'properties').added).toEqual(Object.keys(tricky))
  })

  test('format is inferred from .properties; `format` overrides either way', () => {
    expect(first('x.properties').format).toBe('properties')
    expect(first('x/.dev.vars').format).toBe('dotenv')
    expect(first('x.properties', { format: 'dotenv' }).format).toBe('dotenv')
    expect(first('x/.dev.vars', { format: 'properties' }).format).toBe('properties')
  })

  test('a plain value renders the same bytes in both formats; a blank one stays a placeholder', () => {
    const values = { A: 'plain', B: '' }
    const c = (format: string) =>
      configSchema.parse({ name: 'T', env: { outputs: { f: { pick: ['A', 'B'], format } } } })
    const p = outputs(c('properties'), implicitSchema(c('properties')))[0]!
    const d = outputs(c('dotenv'), implicitSchema(c('dotenv')))[0]!
    expect(render(p, values)).toBe(render(d, values))
    expect(render(p, values)).toBe(`${GENERATED_BANNER}A=plain\n# B=\n`)
  })

  test('an invalid name fails even while its value is blank', () => {
    const c = configSchema.parse({
      name: 'T',
      env: { outputs: { 'a.properties': { rename: { 'BAD NAME': 'A' } } } },
    })
    const o = outputs(c, implicitSchema(c))[0]!
    for (const values of [{}, { A: '' }])
      expect(() => render(o, values)).toThrow(expect.objectContaining({ exitCode: 3 }))
  })

  test('release.before entries: no quotes, no `kit` prefix', () => {
    const parse = (before: string[]) => configSchema.safeParse({ name: 'T', release: { before } })
    expect(parse(['env sync a.properties']).success).toBe(true)
    for (const bad of ['env sync "a b"', "env sync 'x'", 'kit env sync']) {
      const r = parse([bad])
      expect(r.success).toBe(false)
      expect(JSON.stringify(r.error?.issues)).toContain('without the `kit` prefix')
    }
  })

  test('an invalid name is exit 3 naming the output, not the value', () => {
    const c = configSchema.parse({
      name: 'T',
      env: { outputs: { 'a.properties': { rename: { 'BAD NAME': 'A' } } } },
    })
    const o = outputs(c, implicitSchema(c))[0]!
    expect(() => render(o, { A: 'secret-value' })).toThrow(expect.objectContaining({ exitCode: 3 }))
    try {
      render(o, { A: 'secret-value' })
    } catch (e) {
      expect((e as Error).message).toContain('a.properties')
      expect((e as Error).message).not.toContain('secret-value')
    }
  })
})
