import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configSchema, type KitConfig } from '../../src/config/schema'
import {
  compareGithubSecrets,
  distributeCalls,
  expectedGithubSecrets,
  unpassedSecrets,
  workflowInfo,
} from '../../src/lib/env/github'
import {
  assertGithubKeysKnown,
  bundleKeys,
  bundleValue,
  githubHolds,
  githubSecretsModel,
  githubSourceKeys,
  secretValue,
} from '../../src/lib/env/github-config'
import { checkGithubSecretNames } from '../../src/lib/doctor/checks'
import { type Destination, executePush, githubScopeDestination, planPush } from '../../src/lib/env/push'
import { destinationsFor, pushSelections } from '../../src/lib/env/rotate'
import { assertSelection, pushCommand } from '../../src/lib/env/push-run'
import { implicitSchema } from '../../src/lib/env/schema'
import {
  decideGithub,
  githubDropped,
  githubSkippedLine,
  githubTargets,
  skippedLines,
} from '../../src/lib/release/setup'
import { resetSecrets } from '../../src/lib/secrets'

afterEach(() => resetSecrets())

const RELEASE = ['ASC_KEY_ID', 'MATCH_PASSWORD', 'APP_DOTENV']
const parse = (githubSecrets: unknown, extra: Record<string, unknown> = {}): KitConfig =>
  configSchema.parse({ name: 'T', env: { githubSecrets }, ...extra })
const issues = (githubSecrets: unknown): string[] => {
  const r = configSchema.safeParse({ name: 'T', env: { githubSecrets } })
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
}

const object = {
  repo: ['DEPLOY_TOKEN'],
  environments: {
    release: RELEASE,
    production: RELEASE,
    preview: [
      'CLOUDFLARE_ACCOUNT_ID',
      { name: 'CLOUDFLARE_API_TOKEN', from: 'PREVIEW_CLOUDFLARE_API_TOKEN' },
    ],
  },
  bundles: { APP_DOTENV: { match: '^PVCR_(API_URL|SENTRY_DSN)=' } },
}

describe('env.githubSecrets config', () => {
  test('a list is the repo level', () => {
    const model = githubSecretsModel(parse(['DEPLOY_TOKEN', 'OTHER']))
    expect(model.legacy).toBe(true)
    expect(model.scopes).toEqual([
      {
        secrets: [
          { name: 'DEPLOY_TOKEN', from: 'DEPLOY_TOKEN' },
          { name: 'OTHER', from: 'OTHER' },
        ],
      },
    ])
    expect(githubSecretsModel(parse([])).scopes).toEqual([])
    expect(githubSecretsModel(configSchema.parse({ name: 'T' })).scopes).toEqual([])
  })

  test('the object form: repo, environments in order, `from`, bundles', () => {
    const model = githubSecretsModel(parse(object))
    expect(model.legacy).toBe(false)
    expect(model.scopes.map((s) => s.environment)).toEqual([undefined, 'release', 'production', 'preview'])
    expect(model.scopes[1]?.secrets[2]).toEqual({ name: 'APP_DOTENV', bundle: object.bundles.APP_DOTENV })
    expect(model.scopes[3]?.secrets).toEqual([
      { name: 'CLOUDFLARE_ACCOUNT_ID', from: 'CLOUDFLARE_ACCOUNT_ID' },
      { name: 'CLOUDFLARE_API_TOKEN', from: 'PREVIEW_CLOUDFLARE_API_TOKEN' },
    ])
  })

  test('source keys: names, `from` sources and bundle picks, not bundle names', () => {
    const config = parse({
      environments: { preview: [{ name: 'TOKEN', from: 'PREVIEW_TOKEN' }, 'BUNDLE', 'PLAIN'] },
      bundles: { BUNDLE: { pick: ['A', 'B'], match: '^X_' } },
    })
    expect(githubSourceKeys(config)).toEqual(['PREVIEW_TOKEN', 'PLAIN', 'A', 'B'])
    expect(implicitSchema(config).keys.map((k) => k.name)).toEqual(['PREVIEW_TOKEN', 'PLAIN', 'A', 'B'])
  })

  test('@release stands for the release secrets of the configured platforms, in place', () => {
    const ios = { bundleIds: ['a.b'], project: 'p', scheme: 's', output: 'o' }
    const names = (c: KitConfig) =>
      githubSecretsModel(c).scopes.map((s) => [s.environment, s.secrets.map((x) => x.name)])
    const g = {
      environments: { release: ['@release', 'APP_DOTENV'], production: ['FIRST', '@release'] },
      bundles: { APP_DOTENV: { pick: ['A'] } },
    }
    const IOS = [
      'ASC_KEY_ID',
      'ASC_ISSUER_ID',
      'ASC_KEY_P8_BASE64',
      'MATCH_PASSWORD',
      'MATCH_GIT_URL',
      'MATCH_GIT_BASIC_AUTHORIZATION',
    ]
    expect(names(parse(g, { release: { ios } }))).toEqual([
      ['release', [...IOS, 'APP_DOTENV']],
      ['production', ['FIRST', ...IOS]],
    ])
    // Sentry and Android join when the config gains them; MATCH_GIT_BASIC_AUTHORIZATION (CI only) stays last.
    const both = parse(['@release'], {
      release: {
        ios: { ...ios, sentry: { org: 'o', project: 'p' } },
        android: { packageName: 'a', module: ':android' },
      },
    })
    const all = names(both)[0]![1] as string[]
    expect(all).toContain('PLAY_SERVICE_ACCOUNT_BASE64')
    expect(all).toContain('SENTRY_AUTH_TOKEN')
    expect(all.at(-1)).toBe('MATCH_GIT_BASIC_AUTHORIZATION')
    expect(new Set(all).size).toBe(all.length)
    // A name the list gives outright keeps its own entry and its place.
    const own = parse(
      { repo: [{ name: 'MATCH_PASSWORD', from: 'CI_MATCH_PASSWORD' }, '@release'] },
      { release: { ios } },
    )
    expect(githubSecretsModel(own).scopes[0]?.secrets[0]).toEqual({
      name: 'MATCH_PASSWORD',
      from: 'CI_MATCH_PASSWORD',
    })
    expect(
      githubSecretsModel(own).scopes[0]?.secrets.filter((x) => x.name === 'MATCH_PASSWORD'),
    ).toHaveLength(1)
    expect(githubSourceKeys(own)).not.toContain('@release')
    // With a schema, the names it stands for are known.
    own.env!.schema = '.kit/env.ts'
    expect(() => assertGithubKeysKnown(own, ['CI_MATCH_PASSWORD'])).not.toThrow()
    expect(expectedGithubSecrets(parse(g, { release: { ios } }), false).placed[0]).toEqual({
      environment: 'release',
      names: [...IOS, 'APP_DOTENV'],
    })
  })

  test('@release: no platform, a typo and misuse are config errors', () => {
    expect(issues(['@release'])).toEqual([
      'env.githubSecrets: @release needs release.ios or release.android: it stands for their release secrets',
    ])
    expect(issues({ repo: ['@relase'] })[0]).toContain('Unknown token @relase')
    expect(issues([{ name: '@release', from: 'A' }])[0]).toContain('Unknown token @release')
    expect(issues({ repo: ['@x'], bundles: { '@x': { pick: ['A'] } } }).join()).toContain(
      'cannot start with @',
    )
  })

  test('config errors', () => {
    expect(issues(object)).toEqual([])
    expect(issues({ repos: ['A'] }).length).toBeGreaterThan(0)
    expect(issues({ repo: [{ name: 'A' }] }).length).toBeGreaterThan(0)
    expect(issues({ repo: ['B'], bundles: { B: {} } })).toEqual([
      'env.githubSecrets.bundles.B: A bundle needs `pick` or `match`',
    ])
    expect(issues({ repo: ['B'], bundles: { B: { match: '(' } } })[0]).toContain('Not a regular expression')
    expect(issues({ repo: ['A'], bundles: { B: { pick: ['A'] } } })).toEqual([
      'env.githubSecrets.bundles.B: Bundle B is not listed under repo or an environment',
    ])
    expect(issues({ repo: [{ name: 'B', from: 'A' }], bundles: { B: { pick: ['A'] } } })[0]).toContain(
      'B is a bundle; it takes no `from`',
    )
    expect(issues({ repo: ['B', { name: 'X', from: 'B' }], bundles: { B: { pick: ['A'] } } })[0]).toContain(
      'B is a bundle, not a key',
    )
    expect(issues({ environments: { production: ['A', 'A'] } })).toEqual([
      'env.githubSecrets.environments.production.1: A is listed twice',
    ])
    // The list form parsed a repeated name before; it still does.
    expect(issues(['A', 'A'])).toEqual([])
    expect(issues({ environments: { production: ['A'], Production: ['B'] } })[0]).toContain(
      'differ only by case',
    )
  })

  test('with a schema, an unknown key is a config error; the list form and release secrets pass', () => {
    const withSchema = (g: unknown) => parse(g, {}) as KitConfig
    const schema = ['DEPLOY_TOKEN', 'PREVIEW_TOKEN']
    const set = (g: unknown) => {
      const c = withSchema(g)
      c.env!.schema = '.kit/env.ts'
      return c
    }
    expect(() => assertGithubKeysKnown(set(['NOT_DECLARED']), schema)).not.toThrow()
    expect(() =>
      assertGithubKeysKnown(set({ environments: { production: ['ASC_KEY_ID'] } }), schema),
    ).not.toThrow()
    expect(() => assertGithubKeysKnown(set({ repo: ['DEPLOY_TOKN'] }), schema)).toThrow(
      expect.objectContaining({ exitCode: 3, message: expect.stringContaining('DEPLOY_TOKN') }),
    )
    expect(() => assertGithubKeysKnown(set([{ name: 'X', from: 'NOPE' }]), schema)).toThrow(/NOPE/)
    expect(() =>
      assertGithubKeysKnown(
        set({ repo: ['B'], bundles: { B: { pick: ['PREVIEW_TOKEN', 'TYPO'] } } }),
        schema,
      ),
    ).toThrow(/TYPO/)
  })
})

describe('bundles', () => {
  const values = {
    OTHER: 'x',
    PVCR_SENTRY_DSN: 'https://dsn.example/1',
    PVCR_API_URL: 'https://api.example',
    PVCR_REVENUECAT_IOS: '',
    PVCR_SECRET: 'no',
  }
  const bundle = { match: '^PVCR_(API_URL|SENTRY_DSN|REVENUECAT_IOS)=' }
  // What the root .env sets; the values also hold whatever the shell exported.
  const keys = ['OTHER', 'PVCR_SENTRY_DSN', 'PVCR_API_URL', 'PVCR_REVENUECAT_IOS', 'PVCR_SECRET']

  test('`match` only sees keys the .env file sets, never the rest of the environment', () => {
    const shell = { ...values, PVCR_API_URL_FROM_SHELL: 'leak', PATH: '/bin' }
    expect(bundleValue({ match: '^PVCR_API' }, shell, keys)).toBe('PVCR_API_URL=https://api.example\n')
    expect(bundleValue({ match: '.' }, shell, [])).toBeUndefined()
  })

  test('KEY=value lines, newline-terminated; pick first, then matches in .env order; blank values dropped', () => {
    expect(bundleKeys(bundle, keys)).toEqual(['PVCR_SENTRY_DSN', 'PVCR_API_URL', 'PVCR_REVENUECAT_IOS'])
    expect(bundleValue(bundle, values, keys)).toBe(
      'PVCR_SENTRY_DSN=https://dsn.example/1\nPVCR_API_URL=https://api.example\n',
    )
    expect(bundleValue({ pick: ['OTHER'], match: '^PVCR_API' }, values, keys)).toBe(
      'OTHER=x\nPVCR_API_URL=https://api.example\n',
    )
    // A pattern on the key alone works too.
    expect(bundleKeys({ match: '^PVCR_API_URL$' }, keys)).toEqual(['PVCR_API_URL'])
  })

  test('values are quoted as kit writes .env', () => {
    expect(bundleValue({ pick: ['A', 'B'] }, { A: 'has # hash', B: 'a$b' }, [])).toBe(
      "A='has # hash'\nB=a\\$b\n",
    )
  })

  test('an empty bundle is an error naming it', () => {
    const secret = { name: 'APP_DOTENV', bundle: { match: '^NOPE_' } }
    expect(() => secretValue(secret, values, keys)).toThrow(
      expect.objectContaining({ exitCode: 3, message: 'Bundle APP_DOTENV is empty' }),
    )
    expect(() => secretValue({ name: 'B', bundle: { pick: ['PVCR_REVENUECAT_IOS'] } }, values, keys)).toThrow(
      /Bundle B is empty/,
    )
    expect(secretValue({ name: 'T', from: 'OTHER' }, values, keys)).toBe('x')
    expect(secretValue({ name: 'T', from: 'UNSET' }, values, keys)).toBeUndefined()
  })
})

describe('push', () => {
  const environments = (names: string[] | undefined) => async () =>
    names ? { ok: true, names } : { ok: false, names: [], error: 'HTTP 403' }
  const scope = githubSecretsModel(parse(object)).scopes[3]!

  test('a missing environment is an error naming it', async () => {
    const dest = githubScopeDestination('/nowhere', scope, environments(['production']))
    expect(dest.environment).toBe('preview')
    await expect(planPush(dest, {})).rejects.toMatchObject({
      exitCode: 4,
      message: 'GitHub environment "preview" does not exist',
      hint: expect.stringContaining('Settings → Environments'),
    })
  })

  test('environments kit cannot list block the push, with --yes too', async () => {
    const dest = githubScopeDestination('/nowhere', scope, environments(undefined))
    const plan = await planPush(dest, { CLOUDFLARE_ACCOUNT_ID: 'a' }, { proceedOnListFailure: true })
    expect(plan.items.map((i) => i.status)).toEqual(['list-failed', 'list-failed'])
    expect(plan.listError).toBe('HTTP 403')
  })

  test('`from` picks the value; outcomes carry the environment', async () => {
    const puts: [string, string][] = []
    const dest: Destination = {
      ...githubScopeDestination('/nowhere', scope, environments(['preview'])),
      list: async () => ({ ok: true, names: ['CLOUDFLARE_ACCOUNT_ID'] }),
      put: async (key, value) => {
        puts.push([key, value])
        return { code: 0, output: '' }
      },
    }
    const values = {
      CLOUDFLARE_ACCOUNT_ID: 'acct',
      CLOUDFLARE_API_TOKEN: 'deploy',
      PREVIEW_CLOUDFLARE_API_TOKEN: 'preview',
    }
    const plan = await planPush(dest, values)
    expect(plan.items).toEqual([
      { key: 'CLOUDFLARE_ACCOUNT_ID', status: 'overwrite' },
      { key: 'CLOUDFLARE_API_TOKEN', status: 'new' },
    ])
    const seen: string[] = []
    const out = await executePush([plan], values, (d, k) => seen.push(`${k} → ${d}`))
    expect(puts).toEqual([
      ['CLOUDFLARE_ACCOUNT_ID', 'acct'],
      ['CLOUDFLARE_API_TOKEN', 'preview'],
    ])
    expect(seen).toEqual(['preview/CLOUDFLARE_ACCOUNT_ID → github', 'preview/CLOUDFLARE_API_TOKEN → github'])
    expect(out[1]).toEqual({
      destination: 'github',
      environment: 'preview',
      key: 'CLOUDFLARE_API_TOKEN',
      status: 'pushed',
    })
  })

  test('--env: command line and exclusions', () => {
    expect(pushCommand({ environments: ['preview', 'release'] })).toBe(
      'kit env push --env preview --env release',
    )
    expect(() => assertSelection({ workers: true, environments: ['preview'] })).toThrow(/exclusive/)
    expect(() => assertSelection({ all: true, environments: ['preview'] })).toThrow(/exclusive/)
    expect(() => assertSelection({ target: 'edge', environments: ['preview'] })).not.toThrow()
  })

  test('rotate: GitHub holds a key by name, `from` and bundle', () => {
    const config = parse(object)
    expect(destinationsFor(config, 'DEPLOY_TOKEN')).toEqual(['github'])
    expect(destinationsFor(config, 'PREVIEW_CLOUDFLARE_API_TOKEN')).toEqual(['github'])
    expect(destinationsFor(config, 'PVCR_API_URL')).toEqual(['github'])
    // The preview secret of this name takes another key's value.
    expect(githubHolds(config, 'CLOUDFLARE_API_TOKEN')).toBe(false)
    expect(destinationsFor(config, 'PVCR_OTHER')).toEqual([])
    // Only the environments holding the key; the repo level holds DEPLOY_TOKEN, so that one is all of GitHub.
    expect(pushSelections(config, ['PVCR_API_URL'])).toEqual([{ environments: ['release', 'production'] }])
    expect(pushSelections(config, ['PREVIEW_CLOUDFLARE_API_TOKEN'])).toEqual([{ environments: ['preview'] }])
    expect(pushSelections(config, ['DEPLOY_TOKEN', 'PVCR_API_URL'])).toEqual([{ github: true }])
    const workers = parse(object, { targets: { edge: { kind: 'worker', dir: 'edge' } } })
    workers.env!.workerSecrets = { edge: ['PVCR_API_URL'] }
    expect(pushSelections(workers, ['PVCR_API_URL'])).toEqual([
      { target: 'edge', environments: ['release', 'production'] },
    ])
  })
})

describe('check', () => {
  const release = {
    ios: { bundleIds: ['a.b'], project: 'ios/App.xcodeproj', scheme: 'App', output: 'build/ios' },
  }
  const placed = parse({
    repo: ['DEPLOY_TOKEN'],
    environments: { production: ['ASC_KEY_ID', 'APP_DOTENV'], preview: ['CLOUDFLARE_API_TOKEN'] },
    bundles: { APP_DOTENV: { pick: ['A'] } },
  })

  test('the object form: each name in its own scope; a repo copy of an environment secret is stale', () => {
    const expected = expectedGithubSecrets(placed, false)
    expect(expected.placed).toEqual([
      { names: ['DEPLOY_TOKEN'] },
      { environment: 'production', names: ['ASC_KEY_ID', 'APP_DOTENV'] },
      { environment: 'preview', names: ['CLOUDFLARE_API_TOKEN'] },
    ])
    const r = compareGithubSecrets(expected, {
      repo: ['ASC_KEY_ID', 'CLOUDFLARE_API_TOKEN'],
      org: ['DEPLOY_TOKEN'],
      environments: { Production: ['APP_DOTENV'] },
    })
    expect(r.status).toBe('missing')
    expect(r.expected).toEqual([
      'DEPLOY_TOKEN',
      'production/ASC_KEY_ID',
      'production/APP_DOTENV',
      'preview/CLOUDFLARE_API_TOKEN',
    ])
    // Found at the repo level only: missing where the config wants it, and flagged there.
    expect(r.missing).toEqual(['production/ASC_KEY_ID', 'preview/CLOUDFLARE_API_TOKEN'])
    expect(r.staleRepo).toEqual(['ASC_KEY_ID', 'CLOUDFLARE_API_TOKEN'])
    expect(r.missingEnvironments).toEqual(['preview'])
    expect(r.scopes).toEqual([
      { expected: ['DEPLOY_TOKEN'], missing: [] },
      { environment: 'production', expected: ['ASC_KEY_ID', 'APP_DOTENV'], missing: ['ASC_KEY_ID'] },
      { environment: 'preview', expected: ['CLOUDFLARE_API_TOKEN'], missing: ['CLOUDFLARE_API_TOKEN'] },
    ])
    const ok = compareGithubSecrets(expected, {
      repo: ['DEPLOY_TOKEN'],
      environments: { production: ['ASC_KEY_ID', 'APP_DOTENV'], preview: ['CLOUDFLARE_API_TOKEN'] },
    })
    expect(ok).toMatchObject({ status: 'ok', missing: [], staleRepo: [], missingEnvironments: [] })
  })

  test('a repo-level name is not satisfied by an environment', () => {
    const expected = expectedGithubSecrets(parse({ repo: ['DEPLOY_TOKEN'] }), false)
    const r = compareGithubSecrets(expected, { repo: [], environments: { production: ['DEPLOY_TOKEN'] } })
    expect(r.missing).toEqual(['DEPLOY_TOKEN'])
  })

  test('back-compat: the list form is satisfied by any scope', () => {
    const expected = expectedGithubSecrets(parse(['DEPLOY_TOKEN']), false)
    expect(expected).toMatchObject({ required: ['DEPLOY_TOKEN'], placed: [], anywhere: ['DEPLOY_TOKEN'] })
    expect(
      compareGithubSecrets(expected, { repo: [], environments: { production: ['DEPLOY_TOKEN'] } }).status,
    ).toBe('ok')
    expect(compareGithubSecrets(expected, ['DEPLOY_TOKEN'])).toMatchObject({ status: 'ok', staleRepo: [] })
    expect(compareGithubSecrets(expected, []).missing).toEqual(['DEPLOY_TOKEN'])
  })

  describe('workflows', () => {
    let dir = ''
    const workflow = (name: string, body: string) => {
      dir ||= mkdtempSync(join(tmpdir(), 'kit-wf-'))
      mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
      writeFileSync(join(dir, '.github', 'workflows', name), body)
    }
    afterEach(() => {
      if (dir) rmSync(dir, { recursive: true, force: true })
      dir = ''
    })
    const call = (inputs: string, secrets: string) => `on: workflow_dispatch
jobs:
  lint:
    runs-on: ubuntu-latest
    steps: [{ run: echo }]
  ios:
    uses: jordond/kit/.github/workflows/mobile-distribute.yml@abc # v1
    with: ${inputs}
    secrets:
${secrets}
`
    const passes = (...names: string[]) => names.map((n) => `      ${n}: \${{ secrets.${n} }}`).join('\n')

    test('a mobile-distribute call: its environment, plus production when it can reach prod', () => {
      workflow(
        'a.yml',
        call(
          '{ platform: ios, track: ${{ inputs.track }}, environment: release }',
          passes('ASC_KEY_ID', 'APP_DOTENV'),
        ),
      )
      workflow('b.yml', call('{ platform: ios, track: beta }', passes('ASC_KEY_ID')))
      workflow(
        'c.yml',
        call('{ platform: ios, operation: rollout, environment: release }', passes('ASC_KEY_ID')),
      )
      workflow(
        'd.yaml',
        call('{ platform: ios, track: prod }', '      inherit'.replace('      inherit', '      {}')),
      )
      workflow('broken.yml', 'uses: mobile-distribute.yml\n  bad: [')
      expect(distributeCalls(dir)).toEqual([
        {
          environments: ['production', 'release'],
          secrets: { ASC_KEY_ID: 'ASC_KEY_ID', APP_DOTENV: 'APP_DOTENV' },
          releases: ['ios'],
        },
        { environments: [undefined], secrets: { ASC_KEY_ID: 'ASC_KEY_ID' }, releases: ['ios'] },
        // A rollout builds nothing.
        { environments: ['production'], secrets: { ASC_KEY_ID: 'ASC_KEY_ID' }, releases: [] },
        { environments: ['production'], secrets: {}, releases: ['ios'] },
      ])
    })

    test('APP_DOTENV is expected where the caller runs; a repo secret reaches every environment', () => {
      workflow(
        'ios.yml',
        call(
          '{ platform: ios, track: ${{ inputs.track }}, environment: release }',
          passes('ASC_KEY_ID', 'APP_DOTENV'),
        ),
      )
      const config = configSchema.parse({ name: 'T', release })
      const expected = expectedGithubSecrets(config, workflowInfo(dir))
      expect(expected.required).toContain('APP_DOTENV')
      expect(expected.needs).toEqual([
        { environment: 'production', names: ['ASC_KEY_ID', 'APP_DOTENV'] },
        { environment: 'release', names: ['ASC_KEY_ID', 'APP_DOTENV'] },
      ])
      // Release secrets the call does not pass keep the old rule: any scope.
      expect(expected.anywhere).toContain('MATCH_PASSWORD')
      const others = expected.anywhere
      const r = compareGithubSecrets(expected, {
        repo: ['ASC_KEY_ID', ...others],
        environments: { production: ['APP_DOTENV'], release: [] },
      })
      expect(r.missing).toEqual(['release/APP_DOTENV'])
      expect(r.staleRepo).toEqual([])
      expect(compareGithubSecrets(expected, { repo: ['ASC_KEY_ID', 'APP_DOTENV', ...others] }).status).toBe(
        'ok',
      )
    })

    test('a secret passed under another name is expected under the name the repo holds', () => {
      workflow(
        'ios.yml',
        call('{ platform: ios, track: prod }', '      APP_DOTENV: ${{ secrets.MYAPP_ENV }}'),
      )
      const expected = expectedGithubSecrets(configSchema.parse({ name: 'T', release }), workflowInfo(dir))
      expect(expected.needs).toEqual([{ environment: 'production', names: ['MYAPP_ENV'] }])
    })

    test('`secrets: inherit` passes every release secret; no APP_DOTENV is assumed', () => {
      workflow(
        'ios.yml',
        'jobs:\n  ios:\n    uses: ./.github/workflows/mobile-distribute.yml\n    with: { platform: ios, track: prod }\n    secrets: inherit\n',
      )
      const expected = expectedGithubSecrets(configSchema.parse({ name: 'T', release }), workflowInfo(dir))
      expect(expected.needs).toHaveLength(1)
      expect(expected.needs[0]?.environment).toBe('production')
      expect(expected.needs[0]?.names).toContain('MATCH_GIT_BASIC_AUTHORIZATION')
      expect(expected.required).not.toContain('APP_DOTENV')
      expect(expected.anywhere).toEqual([])
    })

    // jordond/PocketVCR, distribute run 46326050601: every secret in the environments, no `secrets:`
    // block, and the job got each one empty.
    test('environment-only secrets: a caller with no `secrets:` block passes none of them', () => {
      const all = ['@release', 'APP_DOTENV']
      const config = parse(
        { environments: { release: all, production: all }, bundles: { APP_DOTENV: { pick: ['A'] } } },
        { release: { ...release, android: { packageName: 'a.b', module: 'android' } } },
      )
      const inputs =
        'platform: ${{ inputs.platform }}\n      track: ${{ inputs.track }}\n      environment: release'
      const job = (rest: string) =>
        `jobs:\n  distribute:\n    uses: jordond/kit/.github/workflows/mobile-distribute.yml@abc # v1\n    with:\n      ${inputs}\n${rest}`
      const names = [
        'ASC_KEY_ID',
        'ASC_ISSUER_ID',
        'ASC_KEY_P8_BASE64',
        'MATCH_PASSWORD',
        'MATCH_GIT_URL',
        'MATCH_GIT_BASIC_AUTHORIZATION',
        'ANDROID_KEYSTORE_BASE64',
        'ANDROID_KEYSTORE_ALIAS',
        'ANDROID_KEYSTORE_PASSWORD',
        'PLAY_SERVICE_ACCOUNT_BASE64',
      ]
      // Every secret is where the config places it, and nothing is at the repo level.
      const present = {
        repo: [],
        environments: { release: [...names, 'APP_DOTENV'], production: [...names, 'APP_DOTENV'] },
      }

      workflow('distribute.yml', job(''))
      const bare = workflowInfo(dir)
      expect(compareGithubSecrets(expectedGithubSecrets(config, bare), present).status).toBe('ok')
      expect(unpassedSecrets(config, bare.calls)).toEqual(names)

      // One platform's names: the other platform's are still not passed.
      workflow('distribute.yml', job(`    secrets:\n${passes(...names.slice(0, 6))}\n`))
      expect(unpassedSecrets(config, workflowInfo(dir).calls)).toEqual(names.slice(6))

      workflow('distribute.yml', job(`    secrets:\n${passes(...names)}\n`))
      expect(unpassedSecrets(config, workflowInfo(dir).calls)).toEqual([])
      workflow('distribute.yml', job('    secrets: inherit\n'))
      expect(unpassedSecrets(config, workflowInfo(dir).calls)).toEqual([])
    })

    test('unpassed: only the platform the job releases; promote and rollout are not judged', () => {
      const config = configSchema.parse({
        name: 'T',
        release: {
          ...release,
          android: { packageName: 'a.b', module: 'android', sentry: { org: 'o', project: 'p' } },
        },
      })
      workflow('a.yml', call('{ platform: android, track: beta }', passes('PLAY_SERVICE_ACCOUNT_BASE64')))
      workflow(
        'b.yml',
        call('{ operation: promote, platform: ios, from: beta, track: prod }', passes('ASC_KEY_ID')),
      )
      expect(unpassedSecrets(config, workflowInfo(dir).calls)).toEqual([
        'ANDROID_KEYSTORE_BASE64',
        'ANDROID_KEYSTORE_ALIAS',
        'ANDROID_KEYSTORE_PASSWORD',
        'SENTRY_AUTH_TOKEN',
      ])
    })

    test('unpassed: platform mobile reports both platforms', () => {
      const config = configSchema.parse({
        name: 'T',
        release: { ...release, android: { packageName: 'a.b', module: 'android' } },
      })
      workflow('a.yml', call('{ platform: mobile, track: beta }', ''))
      const out = unpassedSecrets(config, workflowInfo(dir).calls)
      expect(out).toContain('ASC_KEY_ID')
      expect(out).toContain('ANDROID_KEYSTORE_BASE64')
      expect(out).toContain('PLAY_SERVICE_ACCOUNT_BASE64')
    })

    test('no APP_DOTENV without a caller that passes it', () => {
      workflow('ios.yml', 'jobs:\n  ios:\n    steps:\n      - run: kit release ios\n')
      const expected = expectedGithubSecrets(configSchema.parse({ name: 'T', release }), workflowInfo(dir))
      expect(expected.required).not.toContain('APP_DOTENV')
      expect(expected.needs).toEqual([])
      expect(expected.anywhere).toContain('ASC_KEY_ID')
    })
  })

  test('doctor: warns per environment, stale repo copies, and stays quiet with nothing expected', () => {
    const base = {
      expected: ['production/A'],
      missing: [],
      stale: [],
      staleRepo: [],
      missingEnvironments: [],
    }
    expect(checkGithubSecretNames({ ...base, status: 'skipped', reason: 'x', expected: [] })).toBeUndefined()
    expect(checkGithubSecretNames({ ...base, status: 'skipped', reason: 'gh not installed' })).toMatchObject({
      status: 'skip',
      detail: 'gh not installed',
    })
    expect(
      checkGithubSecretNames({
        ...base,
        status: 'missing',
        missing: ['production/A'],
        missingEnvironments: ['production'],
      }),
    ).toMatchObject({
      id: 'github-secrets',
      status: 'warn',
      detail: 'missing production/A',
      hint: expect.stringContaining('Create the environment production'),
    })
    expect(checkGithubSecretNames({ ...base, status: 'ok', staleRepo: ['A'] })).toMatchObject({
      status: 'warn',
      detail: 'stale repo copy; delete after verifying: A',
    })
    expect(checkGithubSecretNames({ ...base, status: 'ok' })).toMatchObject({ status: 'ok', detail: '1 set' })
    // Not passed by the caller: reported whatever gh said, a skipped listing included.
    for (const status of ['ok', 'skipped'] as const) {
      expect(checkGithubSecretNames({ ...base, status, unpassed: ['ASC_KEY_ID'] })).toMatchObject({
        status: 'warn',
        detail: 'not passed to mobile-distribute.yml: ASC_KEY_ID',
        hint: expect.stringContaining('`secrets:`'),
      })
    }
  })
})

describe('githubTargets: a key another secret takes its place for', () => {
  const ios = (githubSecrets: unknown) =>
    parse(githubSecrets, {
      release: { ios: { bundleIds: ['a.b'], project: 'p', scheme: 's', output: 'o', teamId: 'T' } },
    })

  test('a secret named like the key but fed from another key keeps the key from its own name', () => {
    const c = ios(['@release', { name: 'MATCH_GIT_URL', from: 'MATCH_GIT_URL_CI' }])
    expect(githubTargets(c, ['MATCH_GIT_URL'])).toEqual([])
    expect(githubTargets(c, ['MATCH_GIT_URL_CI'])).toEqual([
      { key: 'MATCH_GIT_URL_CI', name: 'MATCH_GIT_URL' },
    ])
  })

  test('a dropped key is reported by name, and an all-dropped run is not "already set"', async () => {
    const c = ios(['@release', { name: 'MATCH_GIT_URL', from: 'MATCH_GIT_URL_CI' }])
    expect(githubDropped(c, ['MATCH_GIT_URL', 'OTHER'])).toEqual([
      { key: 'MATCH_GIT_URL', source: 'MATCH_GIT_URL_CI' },
    ])
    expect(skippedLines(c, ['MATCH_GIT_URL'])[0]).toBe(
      'GitHub: MATCH_GIT_URL not sent; the secret MATCH_GIT_URL takes its value from MATCH_GIT_URL_CI',
    )
    const flags = { yes: true, interactive: false, dryRun: false } as never
    const d = await decideGithub(flags, undefined, 'x', {
      root: '/nonexistent',
      config: c,
      names: ['MATCH_GIT_URL'],
      changed: false,
    })
    expect(d).toEqual({ github: false, present: false, none: true })
    expect(githubSkippedLine(d)).not.toContain('already set')
  })

  test('unchanged without it', () => {
    expect(githubTargets(ios(['@release']), ['MATCH_GIT_URL'])).toEqual([
      { key: 'MATCH_GIT_URL', name: 'MATCH_GIT_URL' },
    ])
    expect(githubTargets(undefined, ['OTHER'])).toEqual([{ key: 'OTHER', name: 'OTHER' }])
  })
})
