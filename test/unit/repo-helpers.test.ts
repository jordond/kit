import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Args } from 'gunshi'
import * as kit from '../../src'
import {
  computeFlags,
  guardRemote,
  type KitCommand,
  markRepoCommand,
  withBuiltin,
} from '../../src/cli/command'
import { configSchema } from '../../src/config/schema'
import { dotenvAccountId, envAccount, requireEnvAccount } from '../../src/lib/cloudflare'
import { ExitCode, KitError } from '../../src/lib/errors'
import { jsonEmitted, log } from '../../src/lib/log'
import { addChildEnv, childEnv, kitArgv, ProcError, runCapture, runOrThrow } from '../../src/lib/proc'
import { confirmTyped } from '../../src/lib/prompt'
import { requireTools } from '../../src/lib/tools'

const A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

/** A repo root whose `.env` is `dotenv` (none when undefined). */
function repo(dotenv?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'kit-helpers-'))
  if (dotenv !== undefined) writeFileSync(join(dir, '.env'), dotenv)
  return dir
}

const thrown = async (run: () => unknown): Promise<KitError> => {
  try {
    await run()
  } catch (e) {
    if (e instanceof KitError) return e
    throw e
  }
  throw new Error('did not throw')
}

describe('package entry', () => {
  test('exports the helpers repo commands used to copy', () => {
    for (const name of [
      'requireProject',
      'requireTools',
      'confirmTyped',
      'kitArgv',
      'runCapture',
      'runOrThrow',
      'checkWorkerSecrets',
      'startScreenRecording',
      'recordingExt',
      'readWranglerConfig',
      'childEnv',
      'pinCloudflareAccount',
      'd1Query',
      'kvGet',
      'kvPut',
      'kvList',
      'kvDelete',
      'd1Execute',
      'emitJson',
      'resolveDevice',
      'launchApp',
      'pushAppFiles',
      'readAppFile',
    ])
      expect(typeof (kit as Record<string, unknown>)[name]).toBe('function')
  })

  test('emitJson marks the one document through a slot on globalThis, so two copies of log agree', () => {
    const slot = globalThis as { [k: symbol]: unknown }
    const key = Symbol.for('kit.jsonEmitted')
    const out = spyOn(process.stdout, 'write').mockImplementation(() => true)
    const err = spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      slot[key] = undefined
      expect(jsonEmitted()).toBe(false)
      kit.emitJson({ a: 1 })
      expect(slot[key]).toBe(true)
      expect(jsonEmitted()).toBe(true)
      kit.emitJson({ a: 2 })
      expect(out).toHaveBeenCalledTimes(1)
      expect(String(out.mock.calls[0]![0])).toBe('{\n  "a": 1\n}\n')
      expect(String(err.mock.calls.at(-1)![0])).toContain('emitJson called twice')
    } finally {
      slot[key] = undefined
      out.mockRestore()
      err.mockRestore()
    }
  })

  test('checkWorkerSecrets refuses a target without env.workerSecrets before reaching wrangler', async () => {
    const config = configSchema.parse({ name: 'X', env: { workerSecrets: { edge: ['A'] } } })
    const ctx = { root: '/r', config } as unknown as Parameters<typeof kit.checkWorkerSecrets>[0]
    const e = await thrown(() => kit.checkWorkerSecrets(ctx, ['nope']))
    expect(e.exitCode).toBe(ExitCode.usage)
    expect(e.message).toContain('"nope"')
  })

  test('requireProject gives root and config, or exit 3 outside a project', async () => {
    const config = configSchema.parse({ name: 'X' })
    expect(kit.requireProject({ root: '/r', config })).toEqual({ root: '/r', config })
    const e = await thrown(() => kit.requireProject({ root: undefined, config: undefined }))
    expect(e.exitCode).toBe(ExitCode.config)
  })
})

describe('runCapture / runOrThrow { separate: true }', () => {
  const both = ['sh', '-c', 'echo out; echo err >&2; exit "$0"']

  test('runCapture keeps stdout and stderr apart, whatever the exit code', async () => {
    expect(await runCapture([...both, '0'], { separate: true })).toEqual({
      code: 0,
      stdout: 'out\n',
      stderr: 'err\n',
    })
    expect((await runCapture([...both, '3'], { separate: true })).code).toBe(3)
  })

  test('runCapture without it is unchanged: stdout only', async () => {
    expect(await runCapture(['sh', '-c', 'echo out'])).toEqual({ code: 0, stdout: 'out\n' })
  })

  test('runOrThrow returns both outputs on success', async () => {
    expect(await runOrThrow([...both, '0'], { separate: true })).toEqual({ stdout: 'out\n', stderr: 'err\n' })
  })

  test('the thrown error carries the command line, the code and stderr', async () => {
    const cmd = [...both, '7']
    const e = await runOrThrow(cmd, { separate: true }).catch((err: unknown) => err)
    expect(e).toBeInstanceOf(ProcError)
    const err = e as ProcError
    expect(err.cmd).toEqual(cmd)
    expect(err.code).toBe(7)
    expect(err.stderr).toBe('err\n')
    expect(err.output).toBe('out\n')
    expect(err.message).toBe(`${cmd.join(' ')} exited with 7: err`)
  })

  test('a child silent on stderr is reported by its stdout; a merged ProcError keeps its old message', async () => {
    const e = await runOrThrow(['sh', '-c', 'echo why; exit 1'], { separate: true }).catch(
      (err: unknown) => err,
    )
    expect((e as ProcError).message).toBe('sh -c echo why; exit 1 exited with 1: why')
    expect(new ProcError(['x'], 2, 'noise').message).toBe('x exited with 2')
  })
})

describe('kitArgv', () => {
  test('re-runs this kit with --no-env-file and the given argv', () => {
    expect(kitArgv('shots', 'pages', '--quiet')).toEqual([
      process.execPath,
      '--no-env-file',
      process.argv[1]!,
      'shots',
      'pages',
      '--quiet',
    ])
  })
})

describe('requireTools', () => {
  const which = (bin: string) => (bin === 'git' ? '/usr/bin/git' : null)
  const MAGICK = { name: 'magick', brew: 'imagemagick', apt: 'imagemagick' }

  test('passes when every tool is on PATH', () => {
    expect(() => requireTools('kit icons', [{ name: 'git' }], which)).not.toThrow()
    expect(() => requireTools('kit icons', [], which)).not.toThrow()
  })

  test('lists every missing tool, with each package once per manager', async () => {
    const e = await thrown(() =>
      requireTools(
        'kit icons',
        [
          MAGICK,
          { name: 'git' },
          { name: 'convert', brew: 'imagemagick', apt: 'imagemagick' },
          { name: 'ffmpeg' },
        ],
        which,
      ),
    )
    expect(e.exitCode).toBe(ExitCode.precondition)
    expect(e.message).toBe('kit icons needs magick, convert, ffmpeg on PATH')
    expect(e.hint).toBe('brew install imagemagick ffmpeg, or apt install imagemagick ffmpeg')
  })
})

describe('confirmTyped', () => {
  const ask = (answer: string | null, shown: string[] = [], asked: string[] = []) => ({
    target: ['remote app-db', '  wrangler d1 execute'],
    word: 'app-db',
    interactive: true,
    prompt: async (question: string) => {
      asked.push(question)
      return answer
    },
    show: (line: string) => void shown.push(line),
  })

  test('shows the target, then resolves once the word is typed', async () => {
    const shown: string[] = []
    const asked: string[] = []
    await confirmTyped(ask(' app-db \n', shown, asked))
    expect(shown).toEqual(['remote app-db', '  wrangler d1 execute'])
    expect(asked).toEqual(['Type app-db to go on, anything else stops: '])
  })

  test('no terminal: exit 2 before anything is shown or asked', async () => {
    const shown: string[] = []
    const asked: string[] = []
    const e = await thrown(() => confirmTyped({ ...ask('app-db', shown, asked), interactive: false }))
    expect(e.exitCode).toBe(ExitCode.usage)
    expect(e.hint).toContain('no flag skips it')
    expect([shown, asked]).toEqual([[], []])
  })

  test('Ctrl-C or Ctrl-D: exit 130', async () => {
    expect((await thrown(() => confirmTyped(ask(null)))).exitCode).toBe(ExitCode.interrupted)
  })

  test('any other answer: exit 1', async () => {
    for (const answer of ['', 'y', 'yes', 'APP-DB', 'app-db2']) {
      expect((await thrown(() => confirmTyped(ask(answer)))).exitCode).toBe(ExitCode.failed)
    }
  })
})

describe("accountId: 'from-env'", () => {
  test('dotenvAccountId reads the first line that sets it, as kit reads .env', () => {
    expect(dotenvAccountId(`A=1\nCLOUDFLARE_ACCOUNT_ID=${A}\nCLOUDFLARE_ACCOUNT_ID=${B}\n`)).toBe(A)
    expect(dotenvAccountId(`export CLOUDFLARE_ACCOUNT_ID = "${A}" # team\n`)).toBe(A)
    expect(dotenvAccountId(`  CLOUDFLARE_ACCOUNT_ID='${A}'`)).toBe(A)
    expect(dotenvAccountId(`CLOUDFLARE_ACCOUNT_ID=${A} # note`)).toBe(A)
    expect(dotenvAccountId('CLOUDFLARE_ACCOUNT_ID=\n')).toBeUndefined()
    expect(dotenvAccountId('CLOUDFLARE_ACCOUNT_ID= # later\n')).toBeUndefined()
    expect(
      dotenvAccountId(`# CLOUDFLARE_ACCOUNT_ID=${A}\nOTHER_CLOUDFLARE_ACCOUNT_ID=${B}\n`),
    ).toBeUndefined()
  })

  test('envAccount: one source, or two that agree, name the account', () => {
    expect(envAccount(repo(`CLOUDFLARE_ACCOUNT_ID=${A}\n`), {})).toEqual({ id: A })
    expect(envAccount(repo(), { CLOUDFLARE_ACCOUNT_ID: B })).toEqual({ id: B })
    expect(envAccount(repo(`CLOUDFLARE_ACCOUNT_ID=${A}\n`), { CLOUDFLARE_ACCOUNT_ID: ` ${A} ` })).toEqual({
      id: A,
    })
  })

  test('envAccount: none, blank, or two that differ name none', () => {
    expect(envAccount(repo(), {})).toEqual({ problem: 'unset' })
    expect(envAccount(repo('CLOUDFLARE_ACCOUNT_ID=\n'), { CLOUDFLARE_ACCOUNT_ID: '' })).toEqual({
      problem: 'unset',
    })
    expect(envAccount(repo(`CLOUDFLARE_ACCOUNT_ID=${A}\n`), { CLOUDFLARE_ACCOUNT_ID: B })).toEqual({
      problem: 'differs',
    })
  })

  test('requireEnvAccount: exit 3 naming the command and the sources, never the ids', async () => {
    const unset = await thrown(() => requireEnvAccount(repo(), 'kit deploy', {}))
    expect(unset.exitCode).toBe(ExitCode.config)
    expect(unset.message).toBe(
      'kit deploy reaches the Cloudflare account, and CLOUDFLARE_ACCOUNT_ID is not set',
    )
    const differs = await thrown(() =>
      requireEnvAccount(repo(`CLOUDFLARE_ACCOUNT_ID=${A}\n`), 'kit logs', { CLOUDFLARE_ACCOUNT_ID: B }),
    )
    expect(differs.exitCode).toBe(ExitCode.config)
    expect(differs.message).toContain('in the shell differs from the one in .env')
    expect(`${differs.message} ${differs.hint}`).not.toMatch(/a{32}|b{32}/)
    expect(requireEnvAccount(repo(`CLOUDFLARE_ACCOUNT_ID=${A}\n`), 'kit logs', {})).toBe(A)
  })
})

describe('guardRemote', () => {
  const config = (accountId?: string) =>
    configSchema.parse({
      name: 'X',
      targets: { api: { kind: 'worker', dir: 'api' } },
      ...(accountId ? { cloudflare: { accountId } } : {}),
    })
  const ctx = (
    root: string,
    accountId: string | undefined,
    over: { rest?: string[]; dryRun?: boolean } = {},
  ) =>
    withBuiltin({
      root,
      config: config(accountId),
      args: {},
      positionals: [],
      rest: over.rest ?? [],
      flags: computeFlags({ 'dry-run': over.dryRun }),
      log,
    })
  const command = (extra: Partial<KitCommand<Args>>): KitCommand<Args> => ({
    description: 'x',
    run() {},
    ...extra,
  })
  // An empty repo and a process env without the variable: nothing names an account.
  const bare = async (run: (root: string) => Promise<void>) => {
    const before = process.env.CLOUDFLARE_ACCOUNT_ID
    delete process.env.CLOUDFLARE_ACCOUNT_ID
    try {
      await run(repo())
    } finally {
      if (before !== undefined) process.env.CLOUDFLARE_ACCOUNT_ID = before
    }
  }

  test('refuses a remote command under from-env; the check sees the invocation', async () => {
    await bare(async (root) => {
      const always = command({ remote: true })
      const unlessDry = command({ remote: (c) => !c.flags.dryRun })
      expect((await thrown(() => guardRemote(always, ctx(root, 'from-env'), ['logs']))).message).toStartWith(
        'kit logs reaches',
      )
      expect((await thrown(() => guardRemote(unlessDry, ctx(root, 'from-env'), ['deploy']))).exitCode).toBe(3)
      await guardRemote(unlessDry, ctx(root, 'from-env', { dryRun: true }), ['deploy'])
    })
  })

  test('lets through: an unmarked command, no accountId, a passthrough asked for help', async () => {
    await bare(async (root) => {
      await guardRemote(command({}), ctx(root, 'from-env'), ['build'])
      await guardRemote(command({ remote: true }), ctx(root, undefined), ['logs'])
      const tool = command({ remote: true, passthrough: true })
      await guardRemote(tool, ctx(root, 'from-env', { rest: ['api', 'deploy', '--help'] }), ['wrangler'])
      expect(
        (await thrown(() => guardRemote(tool, ctx(root, 'from-env', { rest: ['api'] }), ['wrangler'])))
          .exitCode,
      ).toBe(3)
    })
  })

  describe('a repo command is pinned for any accountId', () => {
    // extraEnv is module-global: put the variable back to unset so no later test sees the pin.
    const unpinned = () => addChildEnv({ CLOUDFLARE_ACCOUNT_ID: undefined })
    afterEach(unpinned)
    const repoCommand = (extra: Partial<KitCommand<Args>>): KitCommand<Args> => {
      const c = command(extra)
      markRepoCommand(c)
      return c
    }
    const withWrangler = (body: string) => {
      const root = repo()
      mkdirSync(join(root, 'api'))
      writeFileSync(join(root, 'api/wrangler.jsonc'), body)
      return root
    }

    test('a literal id', async () => {
      await bare(async (root) => {
        await guardRemote(repoCommand({ remote: true }), ctx(root, A), ['logs'])
        expect(childEnv().CLOUDFLARE_ACCOUNT_ID).toBe(A)
      })
    })

    test("'from-wrangler' reads the worker target's account_id", async () => {
      await bare(async () => {
        const root = withWrangler(`{ // c\n "name": "api", "account_id": "${B}" }`)
        await guardRemote(repoCommand({ remote: true }), ctx(root, 'from-wrangler'), ['logs'])
        expect(childEnv().CLOUDFLARE_ACCOUNT_ID).toBe(B)
      })
    })

    test('a built-in is left as it was: no pin, no config error, even without an account_id', async () => {
      await bare(async () => {
        const root = withWrangler('{ "name": "api" }')
        await guardRemote(command({ remote: true }), ctx(root, 'from-wrangler'), ['logs'])
        await guardRemote(command({ remote: true }), ctx(root, A), ['logs'])
        expect(childEnv().CLOUDFLARE_ACCOUNT_ID).toBeUndefined()
      })
    })

    test("'from-wrangler' without an account_id exits 3 for a repo command", async () => {
      await bare(async () => {
        const root = withWrangler('{ "name": "api" }')
        const e = await thrown(() =>
          guardRemote(repoCommand({ remote: true }), ctx(root, 'from-wrangler'), ['logs']),
        )
        expect(e.exitCode).toBe(3)
        expect(e.message).toContain('No account_id')
      })
    })

    test('a local command is not pinned', async () => {
      await bare(async (root) => {
        await guardRemote(command({}), ctx(root, A), ['build'])
        expect(childEnv().CLOUDFLARE_ACCOUNT_ID).toBeUndefined()
      })
    })
  })

  test('pins the id for every later child', async () => {
    await bare(async () => {
      const root = repo(`CLOUDFLARE_ACCOUNT_ID=${A}\n`)
      await guardRemote(command({ remote: true }), ctx(root, 'from-env'), ['logs'])
      expect(childEnv().CLOUDFLARE_ACCOUNT_ID).toBe(A)
    })
  })
})
