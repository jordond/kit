import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExitCode, KitError } from '../errors'
import { runPiped } from '../proc'
import { redact } from './app-token'

/**
 * Git for `kit accept`, which handles files from a CI artifact and a pull request branch. Nothing
 * from either is ever executed: no hooks (`core.hooksPath=/dev/null`, `--no-verify`), no
 * user or system git config, no install, and no filter or attribute that names a command (none is
 * configured, and the checkout's config is ours).
 */

/** A secret handed to git: a credential helper reads `env` from the child's environment. */
export interface Credential {
  /** The environment variable the helper reads. */
  env: string
  value: string
}

const SAFE_CONFIG = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'commit.gpgsign=false',
]

/** The helper script names the variable; the value is only ever in the child's environment. */
export const credentialHelper = (variable: string): string =>
  `!f() { test "$1" = get && echo username=x-access-token && echo "password=$${variable}"; }; f`

export interface GitOptions {
  cwd?: string
  credential?: Credential
  /** Other secrets to strip from an error. */
  redact?: readonly string[]
}

/** Run git with the safe config; a non-zero exit is a KitError that never carries a secret. */
export async function git(args: readonly string[], opts: GitOptions = {}): Promise<string> {
  const cred = opts.credential
  const cmd = [
    'git',
    ...SAFE_CONFIG,
    ...(cred ? ['-c', 'credential.helper=', '-c', `credential.helper=${credentialHelper(cred.env)}`] : []),
    ...args,
  ]
  const { code, stdout, stderr } = await runPiped(cmd, {
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    env: {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_LITERAL_PATHSPECS: '1',
      GIT_ASKPASS: '',
      ...(cred ? { [cred.env]: cred.value } : {}),
    },
  })
  if (code !== 0) {
    const secrets = [cred?.value, ...(opts.redact ?? [])]
    const said = redact(stderr.trim() || stdout.trim(), secrets)
    throw new KitError(`git ${args[0] ?? ''} failed${said ? `: ${said}` : ''}`, undefined, ExitCode.failed)
  }
  return stdout
}

export interface Checkout {
  dir: string
  cleanup: () => void
}

/** Fetch `sha` (depth 1) from `remote` into a new temp dir and check it out detached. */
export async function checkoutSha(opts: {
  remote: string
  sha: string
  credential?: Credential
}): Promise<Checkout> {
  const dir = mkdtempSync(join(tmpdir(), 'kit-accept-'))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  try {
    await git(['init', '-q'], { cwd: dir })
    await git(
      [
        '-c',
        'transfer.fsckObjects=true',
        '-c',
        'fetch.fsckObjects=true',
        'fetch',
        '-q',
        '--depth',
        '1',
        '--no-tags',
        '--no-recurse-submodules',
        opts.remote,
        opts.sha,
      ],
      {
        cwd: dir,
        ...(opts.credential ? { credential: opts.credential } : {}),
      },
    )
    await git(['-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', 'FETCH_HEAD'], { cwd: dir })
    return { dir, cleanup }
  } catch (e) {
    cleanup()
    throw e
  }
}
