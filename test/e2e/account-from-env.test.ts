import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

// The infra fixture with `cloudflare.accountId: 'from-env'`: the id comes from CLOUDFLARE_ACCOUNT_ID
// in .env and the shell, and commands marked `remote` refuse without exactly one.
const KIT = resolve(import.meta.dir, '../..')
const IN_FILE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const IN_SHELL = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const REFUSAL = 'reaches the Cloudflare account'
let fx: Fixture

const put = (path: string, text: string) => {
  mkdirSync(join(fx.dir, path, '..'), { recursive: true })
  writeFileSync(join(fx.dir, path), text)
}
const inFile = (id = IN_FILE) => appendFileSync(join(fx.dir, '.env'), `CLOUDFLARE_ACCOUNT_ID=${id}\n`)
const shell = (id = IN_SHELL) => ({ env: { CLOUDFLARE_ACCOUNT_ID: id } })
/** The CLOUDFLARE_ACCOUNT_ID each wrangler call saw. */
const seen = () =>
  existsSync(join(fx.dir, '.account.log'))
    ? readFileSync(join(fx.dir, '.account.log'), 'utf8').split('\n').slice(0, -1)
    : []

beforeEach(() => {
  fx = fixture('infra', ['wrangler', 'gh'])
  symlinkSync(join(KIT, 'node_modules/zod'), join(fx.dir, 'node_modules/zod'))
  const config = readFileSync(join(fx.dir, 'kit.config.ts'), 'utf8')
  writeFileSync(join(fx.dir, 'kit.config.ts'), config.replace("'from-wrangler'", "'from-env'"))
  const log = join(fx.dir, '.calls.log')
  fx.script(
    'wrangler',
    `printf '%s\\n' "$(bun -e 'console.log(JSON.stringify({bin:process.argv[1],argv:process.argv.slice(2),cwd:process.cwd()}))' wrangler "$@")" >> "${log}"
echo "$CLOUDFLARE_ACCOUNT_ID" >> "${fx.dir}/.account.log"
echo "wrangler ok"`,
  )
})
afterEach(() => fx.cleanup())

describe('no id anywhere', () => {
  const remote: string[][] = [
    ['deploy', 'edge'],
    ['logs', 'edge'],
    ['wrangler', 'edge', 'whoami'],
    ['release', 'rollback', 'edge'],
    ['release', 'rollback', 'edge', '--dry-run'],
    ['env', 'push', '--yes'],
    ['env', 'push', '--target', 'edge', '--github', '--yes'],
    ['env', 'rotate', 'API_SECRET', '--push', '--yes'],
    ['db', 'migrate', '--remote', '--db', 'db', '--yes'],
    ['db', 'list', '--remote', '--db', 'db'],
    ['db', 'backup', '--remote', '--db', 'db'],
    ['db', 'exec', '--remote', '--db', 'db', 'SELECT 1'],
  ]
  for (const argv of remote) {
    test(`kit ${argv.join(' ')} refuses with exit 3`, async () => {
      const r = await fx.kit(argv)
      expect(r.code).toBe(3)
      expect(r.stderr).toContain(`${REFUSAL}, and CLOUDFLARE_ACCOUNT_ID is not set`)
      expect(r.stderr).toContain('Put the account id in .env as CLOUDFLARE_ACCOUNT_ID=')
      expect(fx.calls()).toEqual([])
    })
  }

  test('the refusal names the command, and --json carries it', async () => {
    const r = await fx.kit(['db', 'migrate', '--remote', '--db', 'db', '--json'])
    expect(r.code).toBe(3)
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, exitCode: 3 })
    expect(JSON.parse(r.stdout).error).toStartWith(`kit db migrate ${REFUSAL}`)
  })

  const local: string[][] = [
    ['deploy', 'edge', '--dry-run'],
    ['db', 'migrate', '--db', 'db'],
    ['db', 'list', '--db', 'db'],
    ['env', 'push', '--github', '--dry-run'],
    ['env', 'rotate', 'API_SECRET', '--dry-run'],
    ['env', 'sync'],
    ['config'],
  ]
  for (const argv of local) {
    test(`kit ${argv.join(' ')} stays local and runs`, async () => {
      const r = await fx.kit(argv)
      expect(r.stderr).not.toContain(REFUSAL)
      expect(r.code).toBe(0)
    })
  }

  test('--help never refuses, a passthrough tool’s own included', async () => {
    for (const argv of [
      ['deploy', '--help'],
      ['logs', 'edge', '--help'],
      ['release', 'rollback', '-h'],
      ['wrangler', '--help'],
    ]) {
      const r = await fx.kit(argv)
      expect(r.stderr).not.toContain(REFUSAL)
      expect(r.code).toBe(0)
    }
    const r = await fx.kit(['wrangler', 'edge', 'deploy', '--help'])
    expect(r.code).toBe(0)
    expect(fx.calls().map((c) => c.argv.join(' '))).toEqual(['deploy --help'])
  })
})

describe('one id', () => {
  test('from .env: pinned for the remote command', async () => {
    inFile()
    expect((await fx.kit(['wrangler', 'edge', 'whoami'])).code).toBe(0)
    expect((await fx.kit(['db', 'list', '--remote', '--db', 'db'])).code).toBe(0)
    expect(seen()).toEqual([IN_FILE, IN_FILE])
  })

  test('from the shell alone: pinned', async () => {
    expect((await fx.kit(['wrangler', 'edge', 'whoami'], shell())).code).toBe(0)
    expect(seen()).toEqual([IN_SHELL])
  })

  test('the shell and .env agree: pinned', async () => {
    inFile(`"${IN_FILE}" # the team account`)
    expect((await fx.kit(['deploy', 'edge'], shell(IN_FILE))).code).toBe(0)
    expect(seen()).toEqual([IN_FILE])
  })

  test('a blank value counts as unset', async () => {
    inFile('')
    const r = await fx.kit(['logs', 'edge'], shell('  '))
    expect(r.code).toBe(3)
    expect(r.stderr).toContain('CLOUDFLARE_ACCOUNT_ID is not set')
  })
})

describe('the shell and .env name different accounts', () => {
  beforeEach(() => inFile())

  test('a remote command refuses, naming the sources and neither id', async () => {
    for (const argv of [
      ['deploy', 'edge'],
      ['db', 'migrate', '--remote', '--db', 'db', '--yes'],
      ['release', 'rollback', 'edge', '--dry-run'],
    ]) {
      const r = await fx.kit(argv, shell())
      expect(r.code).toBe(3)
      expect(r.stderr).toContain(
        `${REFUSAL}, and CLOUDFLARE_ACCOUNT_ID in the shell differs from the one in .env`,
      )
      expect(r.stderr).toContain('unset CLOUDFLARE_ACCOUNT_ID')
      expect(r.stderr + r.stdout).not.toContain(IN_FILE)
      expect(r.stderr + r.stdout).not.toContain(IN_SHELL)
    }
    expect(fx.calls()).toEqual([])
  })

  test('a local command still runs', async () => {
    const r = await fx.kit(['db', 'migrate', '--db', 'db'], shell())
    expect(r.code).toBe(0)
    expect(r.stderr).not.toContain(REFUSAL)
  })
})

describe('repo commands', () => {
  beforeEach(() => {
    put(
      '.kit/commands/purge.ts',
      `import { defineCommand, runOrThrow } from '@jordond/kit'
export default defineCommand({
  description: 'Purge the cache',
  remote: (ctx) => !ctx.flags.dryRun,
  async run(ctx) {
    if (ctx.flags.dryRun) return ctx.log.step('would purge')
    await runOrThrow(['wrangler', 'purge'], { cwd: ctx.root })
  },
})
`,
    )
    put(
      '.kit/commands/ship.ts',
      `import { defineCommand } from '@jordond/kit'
export default defineCommand({
  description: 'Deploy edge through the built-in',
  async run(ctx) {
    await ctx.builtin('deploy', { positionals: ['edge'], args: {} })
  },
})
`,
    )
  })

  test('one marked remote refuses like a built-in, and gets the pin', async () => {
    const refused = await fx.kit(['purge'])
    expect(refused.code).toBe(3)
    expect(refused.stderr).toContain(`kit purge ${REFUSAL}`)
    expect((await fx.kit(['purge', '--dry-run'])).code).toBe(0)
    expect(fx.calls()).toEqual([])
    inFile()
    expect((await fx.kit(['purge'])).code).toBe(0)
    expect(seen()).toEqual([IN_FILE])
  })

  test('a built-in run through ctx.builtin is still guarded', async () => {
    const r = await fx.kit(['ship'])
    expect(r.code).toBe(3)
    expect(r.stderr).toContain(`kit deploy ${REFUSAL}`)
    expect(fx.calls()).toEqual([])
  })
})
