import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

/**
 * `env.githubSecrets` with environments and bundles, against a fake `gh` that records its argv and
 * what it was piped. No real `gh` runs: the fake is first on PATH.
 */

const KIT = resolve(import.meta.dir, '../..')
const SECRET = 's3cr3t-value-0123456789'
const TOKEN = 'ghp_token_value_xyz'
const PREVIEW = 'preview-token-value-777'
const API_URL = 'https://api.example.com'
const DSN = 'https://key@dsn.example.com/1'
const VALUES = [SECRET, TOKEN, PREVIEW, API_URL, DSN]
let fx: Fixture

const CONFIG = (githubSecrets: string) => `export default {
  name: 'Infra',
  env: { schema: '.kit/env.ts', githubSecrets: ${githubSecrets} },
}
`
const ENVIRONMENTS = `{
  repo: ['DEPLOY_TOKEN'],
  environments: {
    release: ['API_SECRET', 'APP_DOTENV'],
    production: ['API_SECRET', 'APP_DOTENV'],
    preview: [{ name: 'CLOUDFLARE_API_TOKEN', from: 'PREVIEW_TOKEN' }],
  },
  bundles: { APP_DOTENV: { match: '^APP_(API_URL|DSN|UNSET)=' } },
}`

interface Remote {
  environments?: string[]
  /** Secret names per scope; `repo` is the repo level. */
  secrets?: Record<string, string[]>
  /** The environments call fails. */
  noEnvironments?: boolean
}

/** A `gh` that answers the list calls from `remote`, logs every call, and saves each `secret set` stdin. */
function fakeGh(remote: Remote = {}): void {
  const json = (names: string[]) => JSON.stringify(names.map((name) => ({ name })))
  const scopes = Object.entries(remote.secrets ?? {})
    .filter(([scope]) => scope !== 'repo')
    .map(([scope, names]) => `  "secret list --env ${scope} "*) echo '${json(names)}' ;;`)
    .join('\n')
  const environments = remote.noEnvironments
    ? `echo 'HTTP 403: Resource not accessible' >&2; exit 1`
    : `echo '{"environments":${json(remote.environments ?? ['release', 'production', 'preview'])}}'`
  fx.script(
    'gh',
    `printf '%s\\n' "$(bun -e 'console.log(JSON.stringify({bin:"gh",argv:process.argv.slice(1),cwd:process.cwd()}))' "$@")" >> "${fx.dir}/.calls.log"
case "$*" in
  "secret set "*) { printf '%s<<' "$*"; cat; printf '>>\\n'; } >> "${fx.dir}/.stdin.log" ;;
  *repos/*/environments*) ${environments} ;;
  *organization-secrets*) echo '{"secrets":[]}' ;;
${scopes}
  "secret list --env "*) echo '[]' ;;
  "secret list "*) echo '${json(remote.secrets?.repo ?? [])}' ;;
esac`,
  )
}

beforeEach(() => {
  fx = fixture('infra', ['wrangler', 'gh'])
  symlinkSync(join(KIT, 'node_modules/zod'), join(fx.dir, 'node_modules/zod'))
  writeFileSync(join(fx.dir, 'kit.config.ts'), CONFIG(ENVIRONMENTS))
  writeFileSync(
    join(fx.dir, '.kit/env.ts'),
    `import { z } from 'zod'
export default z.object({
  API_SECRET: z.string().min(16),
  PUBLIC_URL: z.url().meta({ secret: false }),
  DEPLOY_TOKEN: z.string().optional(),
  PREVIEW_TOKEN: z.string().optional(),
  APP_API_URL: z.url().optional().meta({ secret: false }),
  APP_DSN: z.string().optional(),
  APP_UNSET: z.string().optional(),
  APP_PRIVATE: z.string().optional(),
})
`,
  )
  writeFileSync(
    join(fx.dir, '.env'),
    `${readFileSync(join(fx.dir, '.env'), 'utf8').trimEnd()}
PREVIEW_TOKEN=${PREVIEW}
APP_DSN=${DSN}
APP_API_URL=${API_URL}
APP_PRIVATE=not-in-the-bundle
`,
  )
  fakeGh()
})
afterEach(() => fx.cleanup())

const calls = () => fx.calls().map((c) => c.argv.join(' '))
const sets = () => calls().filter((c) => c.startsWith('secret set'))
const stdin = () =>
  existsSync(join(fx.dir, '.stdin.log')) ? readFileSync(join(fx.dir, '.stdin.log'), 'utf8') : ''
const BUNDLE = `APP_DSN=${DSN}\nAPP_API_URL=${API_URL}\n`

describe('env push with environments', () => {
  test('--dry-run lists environment/NAME pairs and sets nothing', async () => {
    fakeGh({ secrets: { production: ['API_SECRET'] } })
    const r = await fx.kit(['env', 'push', '--github', '--dry-run'])
    expect(r.code).toBe(0)
    for (const line of [
      'github',
      '  DEPLOY_TOKEN  new',
      '  release/API_SECRET  new',
      '  release/APP_DOTENV  new',
      '  production/API_SECRET  overwrite',
      '  production/APP_DOTENV  new',
      '  preview/CLOUDFLARE_API_TOKEN  new',
    ]) {
      expect(r.stderr).toContain(line)
    }
    expect(r.stderr.match(/github/g)).toHaveLength(1)
    expect(sets()).toEqual([])
    for (const v of VALUES) expect(r.stdout + r.stderr).not.toContain(v)
  })

  test('--yes: one `gh secret set NAME --env ENV` per pair, values on stdin and never in argv', async () => {
    // A shell variable the bundle's pattern matches is not a .env line: it stays out.
    const r = await fx.kit(['env', 'push', '--yes', '--json'], { env: { APP_UNSET: 'from-the-shell' } })
    expect(r.code).toBe(0)
    expect(stdin()).not.toContain('from-the-shell')
    expect(calls()).toEqual([
      'secret list --json name',
      'api repos/{owner}/{repo}/environments?per_page=100',
      'secret list --env release --json name',
      'secret list --env production --json name',
      'secret list --env preview --json name',
      'secret set DEPLOY_TOKEN',
      'secret set API_SECRET --env release',
      'secret set APP_DOTENV --env release',
      'secret set API_SECRET --env production',
      'secret set APP_DOTENV --env production',
      'secret set CLOUDFLARE_API_TOKEN --env preview',
    ])
    // The bundle ends with its own newline; a single value has none.
    expect(stdin()).toBe(
      [
        `secret set DEPLOY_TOKEN<<${TOKEN}>>`,
        `secret set API_SECRET --env release<<${SECRET}>>`,
        `secret set APP_DOTENV --env release<<${BUNDLE}>>`,
        `secret set API_SECRET --env production<<${SECRET}>>`,
        `secret set APP_DOTENV --env production<<${BUNDLE}>>`,
        `secret set CLOUDFLARE_API_TOKEN --env preview<<${PREVIEW}>>`,
        '',
      ].join('\n'),
    )
    for (const c of fx.calls()) for (const v of VALUES) expect(c.argv.join(' ')).not.toContain(v)
    for (const v of VALUES) expect(r.stdout + r.stderr).not.toContain(v)
    const { outcomes, ok } = JSON.parse(r.stdout)
    expect(ok).toBe(true)
    expect(outcomes[0]).toEqual({ destination: 'github', key: 'DEPLOY_TOKEN', status: 'pushed' })
    expect(outcomes[5]).toEqual({
      destination: 'github',
      environment: 'preview',
      key: 'CLOUDFLARE_API_TOKEN',
      status: 'pushed',
    })
  })

  test('--env narrows to the named environments, the repo level skipped', async () => {
    const r = await fx.kit(['env', 'push', '--env', 'preview', '--env', 'release', '--yes'])
    expect(r.code).toBe(0)
    expect(sets()).toEqual([
      'secret set API_SECRET --env release',
      'secret set APP_DOTENV --env release',
      'secret set CLOUDFLARE_API_TOKEN --env preview',
    ])
    expect(r.stderr).toContain('preview/CLOUDFLARE_API_TOKEN → github')
  })

  test('--env: an environment the config lacks, or --workers with it, is a usage error', async () => {
    const unknown = await fx.kit(['env', 'push', '--env', 'staging', '--yes'])
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain('No env.githubSecrets.environments.staging')
    expect(unknown.stderr).toContain('release, production, preview')
    expect((await fx.kit(['env', 'push', '--env', 'preview', '--workers'])).code).toBe(2)
    expect(calls()).toEqual([])
  })

  test('a missing environment stops the run naming it, before anything is set', async () => {
    fakeGh({ environments: ['release', 'production'] })
    for (const flags of [['--yes'], ['--dry-run']]) {
      const r = await fx.kit(['env', 'push', '--github', ...flags])
      expect(r.code).toBe(4)
      expect(r.stderr).toContain('GitHub environment "preview" does not exist')
      expect(r.stderr).toContain('Settings → Environments')
    }
    expect(sets()).toEqual([])
  })

  test('environments gh cannot list: nothing goes to an environment, with --yes too', async () => {
    fakeGh({ noEnvironments: true })
    const r = await fx.kit(['env', 'push', '--github', '--yes', '--json'])
    expect(r.code).toBe(1)
    expect(sets()).toEqual(['secret set DEPLOY_TOKEN'])
    const { outcomes, ok } = JSON.parse(r.stdout)
    expect(ok).toBe(false)
    expect(
      outcomes
        .filter((o: { environment?: string }) => o.environment)
        .map((o: { status: string }) => o.status),
    ).toEqual(Array(5).fill('list-failed'))
  })

  test('an empty bundle is an error at push time', async () => {
    writeFileSync(
      join(fx.dir, 'kit.config.ts'),
      CONFIG(ENVIRONMENTS.replace('^APP_(API_URL|DSN|UNSET)=', '^APP_UNSET$')),
    )
    const r = await fx.kit(['env', 'push', '--github', '--yes'])
    expect(r.code).toBe(3)
    expect(r.stderr).toContain('Bundle APP_DOTENV is empty')
    expect(sets()).toEqual([])
  })

  test('a key the schema does not declare is a config error', async () => {
    writeFileSync(
      join(fx.dir, 'kit.config.ts'),
      CONFIG(`{ environments: { preview: ['CLOUDFLARE_ACOUNT_ID'] } }`),
    )
    const r = await fx.kit(['env', 'push', '--github', '--dry-run'])
    expect(r.code).toBe(3)
    expect(r.stderr).toContain('env.githubSecrets names unknown key(s): CLOUDFLARE_ACOUNT_ID')
    expect(calls()).toEqual([])
  })

  test('back-compat: a list pushes at the repo level with no --env and no environments call', async () => {
    writeFileSync(join(fx.dir, 'kit.config.ts'), CONFIG(`['DEPLOY_TOKEN']`))
    const r = await fx.kit(['env', 'push', '--github', '--yes', '--json'])
    expect(r.code).toBe(0)
    expect(calls()).toEqual(['secret list --json name', 'secret set DEPLOY_TOKEN'])
    expect(stdin()).toBe(`secret set DEPLOY_TOKEN<<${TOKEN}>>\n`)
    expect(JSON.parse(r.stdout).outcomes).toEqual([
      { destination: 'github', key: 'DEPLOY_TOKEN', status: 'pushed' },
    ])
  })
})

describe('env check and doctor with environments', () => {
  const complete = {
    repo: ['DEPLOY_TOKEN'],
    release: ['API_SECRET', 'APP_DOTENV'],
    production: ['API_SECRET', 'APP_DOTENV'],
    preview: ['CLOUDFLARE_API_TOKEN'],
  }

  test('everything in its scope: ok', async () => {
    fakeGh({ secrets: complete })
    const r = await fx.kit(['env', 'check', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).github).toMatchObject({
      status: 'ok',
      missing: [],
      staleRepo: [],
      missingEnvironments: [],
    })
  })

  test('missing per environment, a stale repo copy, and an environment that does not exist', async () => {
    fakeGh({
      environments: ['release', 'production'],
      secrets: {
        repo: ['DEPLOY_TOKEN', 'API_SECRET'],
        release: ['API_SECRET', 'APP_DOTENV'],
        production: ['APP_DOTENV'],
      },
    })
    const r = await fx.kit(['env', 'check', '--json'])
    expect(r.code).toBe(3)
    expect(JSON.parse(r.stdout).github).toMatchObject({
      status: 'missing',
      missing: ['production/API_SECRET', 'preview/CLOUDFLARE_API_TOKEN'],
      staleRepo: ['API_SECRET'],
      missingEnvironments: ['preview'],
    })
    const human = await fx.kit(['env', 'check'])
    expect(human.stderr).toContain(
      'GitHub secrets missing: production/API_SECRET, preview/CLOUDFLARE_API_TOKEN',
    )
    expect(human.stderr).toContain('GitHub environment "preview" does not exist')
    expect(human.stderr).toContain('stale repo copy; delete after verifying: API_SECRET')
    expect(sets()).toEqual([])

    const doctor = await fx.kit(['doctor', '--json'])
    const check = JSON.parse(doctor.stdout).checks.find((c: { id: string }) => c.id === 'github-secrets')
    expect(check).toMatchObject({
      status: 'warn',
      detail: 'missing production/API_SECRET, preview/CLOUDFLARE_API_TOKEN',
    })
    expect(check.hint).toContain('Create the environment preview')
  })

  test('APP_DOTENV: expected in the environments a mobile-distribute caller runs in', async () => {
    writeFileSync(join(fx.dir, 'kit.config.ts'), CONFIG(`['DEPLOY_TOKEN']`))
    mkdirSync(join(fx.dir, '.github/workflows'), { recursive: true })
    writeFileSync(
      join(fx.dir, '.github/workflows/release.yml'),
      `on: workflow_dispatch
jobs:
  ios:
    uses: jordond/kit/.github/workflows/mobile-distribute.yml@abc # v1
    with:
      platform: ios
      track: \${{ inputs.track }}
      environment: release
    secrets:
      APP_DOTENV: \${{ secrets.APP_DOTENV }}
`,
    )
    fakeGh({ secrets: { repo: ['DEPLOY_TOKEN'], release: ['APP_DOTENV'] } })
    const r = await fx.kit(['env', 'check', '--json'])
    expect(r.code).toBe(3)
    expect(JSON.parse(r.stdout).github).toMatchObject({
      expected: ['DEPLOY_TOKEN', 'production/APP_DOTENV', 'release/APP_DOTENV'],
      missing: ['production/APP_DOTENV'],
    })
    const doctor = await fx.kit(['doctor', '--json'])
    expect(
      JSON.parse(doctor.stdout).checks.find((c: { id: string }) => c.id === 'github-secrets'),
    ).toMatchObject({
      status: 'warn',
      detail: 'missing production/APP_DOTENV',
    })
    fakeGh({ secrets: { repo: ['DEPLOY_TOKEN'], release: ['APP_DOTENV'], production: ['APP_DOTENV'] } })
    expect((await fx.kit(['env', 'check'])).code).toBe(0)
  })

  // jordond/PocketVCR, distribute run 46326050601: the job ran in `release`, which held every
  // secret, and got each one empty, because the caller had no `secrets:` block.
  test('environment-only secrets: the caller must still name each release secret', async () => {
    const ANDROID = [
      'ANDROID_KEYSTORE_BASE64',
      'ANDROID_KEYSTORE_ALIAS',
      'ANDROID_KEYSTORE_PASSWORD',
      'PLAY_SERVICE_ACCOUNT_BASE64',
    ]
    writeFileSync(
      join(fx.dir, 'kit.config.ts'),
      `export default {
  name: 'Infra',
  env: { githubSecrets: { environments: { release: ['@release'], production: ['@release'] } } },
  release: { android: { packageName: 'a.b', module: 'android' } },
}
`,
    )
    const caller = (secrets: string) => {
      mkdirSync(join(fx.dir, '.github/workflows'), { recursive: true })
      writeFileSync(
        join(fx.dir, '.github/workflows/distribute.yml'),
        `on: workflow_dispatch
jobs:
  distribute:
    uses: jordond/kit/.github/workflows/mobile-distribute.yml@abc # v1
    with:
      platform: \${{ inputs.platform }}
      track: \${{ inputs.track }}
      environment: release
${secrets}`,
      )
    }
    const doctor = async () =>
      JSON.parse((await fx.kit(['doctor', '--json'])).stdout).checks.find(
        (c: { id: string }) => c.id === 'github-secrets',
      )
    fakeGh({
      environments: ['release', 'production'],
      secrets: { repo: [], release: ANDROID, production: ANDROID },
    })

    caller('')
    const r = await fx.kit(['env', 'check', '--json'])
    expect(r.code).toBe(3)
    expect(JSON.parse(r.stdout).github).toMatchObject({ status: 'ok', missing: [], unpassed: ANDROID })
    expect((await fx.kit(['env', 'check'])).stderr).toContain(
      `GitHub secrets not passed to mobile-distribute.yml: ${ANDROID.join(', ')}`,
    )
    expect(await doctor()).toMatchObject({
      status: 'warn',
      detail: `not passed to mobile-distribute.yml: ${ANDROID.join(', ')}`,
    })

    caller(`    secrets:\n${ANDROID.map((n) => `      ${n}: \${{ secrets.${n} }}`).join('\n')}\n`)
    const named = await fx.kit(['env', 'check', '--json'])
    expect(named.code).toBe(0)
    expect(JSON.parse(named.stdout).github).toMatchObject({ status: 'ok', unpassed: [] })
    expect(await doctor()).toMatchObject({ status: 'ok' })
  })
})
