import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfigFile, parseConfig } from '../../src/config/load'
import type { KitConfig } from '../../src/config/schema'
import { checkBuildValues } from '../../src/lib/doctor/checks'
import { buildValueProblems } from '../../src/lib/release/build-values'
import { redact, resetSecrets } from '../../src/lib/secrets'

const dirs: string[] = []
afterEach(() => {
  resetSecrets()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'kit-values-'))
  dirs.push(dir)
  return dir
}

const config = {
  release: {
    buildValues: {
      ANDROID_STORE_KEY: { platforms: ['android'], match: '^goog_.+', hint: 'docs/store-key.md' },
      IOS_STORE_KEY: { platforms: ['ios'], match: '^appl_.+' },
      API_URL: { optional: true, match: '^https://' },
    },
  },
} as unknown as KitConfig
const good = { ANDROID_STORE_KEY: 'goog_abcdef', IOS_STORE_KEY: 'appl_abcdef' }
const messages = async (env: Record<string, string>, platforms: ('ios' | 'android')[] = ['android']) =>
  (await buildValueProblems('/nowhere', config, platforms, env)).map((p) => p.message)

describe('buildValueProblems', () => {
  test('missing and blank are the same; the hint follows', async () => {
    const missing = ['ANDROID_STORE_KEY is missing (docs/store-key.md)']
    expect(await messages({})).toEqual(missing)
    expect(await messages({ ANDROID_STORE_KEY: '' })).toEqual(missing)
    expect(await messages({ ANDROID_STORE_KEY: ' \t ' })).toEqual(missing)
  })

  test('a wrong prefix, or only the prefix, does not match', async () => {
    const bad = ['ANDROID_STORE_KEY does not match ^goog_.+ (docs/store-key.md)']
    expect(await messages({ ANDROID_STORE_KEY: 'test_abcdef' })).toEqual(bad)
    expect(await messages({ ANDROID_STORE_KEY: ' goog_ ' })).toEqual(bad)
  })

  test('the value is trimmed before it is matched', async () => {
    expect(await messages({ ANDROID_STORE_KEY: '  goog_abcdef \n' })).toEqual([])
  })

  test('optional: unset or blank passes, a set value must match', async () => {
    expect(await messages(good)).toEqual([])
    expect(await messages({ ...good, API_URL: ' ' })).toEqual([])
    expect(await messages({ ...good, API_URL: 'http://x' })).toEqual(['API_URL does not match ^https://'])
  })

  test('only the platforms asked for, every problem at once', async () => {
    expect(await messages({}, ['ios'])).toEqual(['IOS_STORE_KEY is missing'])
    expect(await messages({ API_URL: 'ftp://x' }, ['android', 'ios'])).toEqual([
      'ANDROID_STORE_KEY is missing (docs/store-key.md)',
      'IOS_STORE_KEY is missing',
      'API_URL does not match ^https://',
    ])
  })

  test('every declared value is masked in later output, the other platform included', async () => {
    await messages(good)
    expect(redact('a goog_abcdef b appl_abcdef')).toBe('a *** b ***')
  })
})

describe('with env.schema', () => {
  const withSchema = (schema: string, buildValues: object) => {
    const root = tmp()
    const zod = join(import.meta.dir, '../../src/zod.ts')
    writeFileSync(
      join(root, 'env.ts'),
      `import { z } from '${zod}'\nexport default z.object({ ${schema} })\n`,
    )
    const cfg = { env: { schema: 'env.ts' }, release: { buildValues } } as unknown as KitConfig
    return async (env: Record<string, string>) =>
      (await buildValueProblems(root, cfg, ['android'], env)).map((p) => p.message)
  }

  test('the schema holds the format; a release still requires a key the schema leaves optional', async () => {
    const check = withSchema("API_URL: z.string().startsWith('https://').optional()", { API_URL: {} })
    expect(await check({ API_URL: 'https://x' })).toEqual([])
    expect(await check({})).toEqual(['API_URL is missing'])
    expect(await check({ API_URL: 'http://x' })).toEqual(['API_URL fails its rule in env.ts'])
  })

  test('match narrows the schema rule, and both are reported', async () => {
    const check = withSchema('KEY: z.string().min(8)', { KEY: { match: '^goog_' } })
    expect(await check({ KEY: 'test_abcdef' })).toEqual(['KEY does not match ^goog_'])
    expect(await check({ KEY: 'no' })).toEqual(['KEY does not match ^goog_ and fails its rule in env.ts'])
  })

  test('a schema message that quotes the value is not repeated', async () => {
    const check = withSchema('KEY: z.string().refine(() => false, { error: (i) => `bad ${i.input}` })', {
      KEY: {},
    })
    expect(await check({ KEY: 'abc' })).toEqual(['KEY fails its rule in env.ts'])
  })

  test('a key the schema does not declare uses match alone', async () => {
    const check = withSchema('OTHER: z.string()', { KEY: { match: '^goog_' } })
    expect(await check({ KEY: 'goog_abcdef' })).toEqual([])
  })
})

describe('config', () => {
  const parse = (rule: object) =>
    parseConfig({ name: 'app', targets: {}, release: { buildValues: { KEY: rule } } }).result

  test('an invalid regex fails the load, naming the key', async () => {
    const file = join(tmp(), 'kit.config.ts')
    writeFileSync(
      file,
      "export default { name: 'app', targets: {}, release: { buildValues: { KEY: { match: '^goog_(' } } } }\n",
    )
    await expect(loadConfigFile(file, 'kit.config.ts', { warn: () => {} })).rejects.toThrow(
      'release.buildValues.KEY.match: Expected a valid regular expression source',
    )
  })

  test('platforms are ios and android, at least one when given', () => {
    expect(parse({}).success).toBe(true)
    expect(parse({ platforms: ['ios'] }).success).toBe(true)
    expect(parse({ platforms: [] }).success).toBe(false)
    expect(parse({ platforms: ['web'] }).success).toBe(false)
  })
})

describe('doctor', () => {
  test('warns and never fails, also when the schema does not load', async () => {
    expect(await checkBuildValues(async () => [])).toMatchObject({ status: 'ok' })
    expect(
      await checkBuildValues(async () => [{ message: 'A is missing' }, { message: 'B does not match ^x' }]),
    ).toMatchObject({ id: 'build-values', status: 'warn', detail: 'A is missing, B does not match ^x' })
    const broken = await checkBuildValues(async () => {
      throw new Error('env.schema not found')
    })
    expect(broken).toMatchObject({ status: 'warn', detail: 'env.schema not found' })
  })
})
