import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Flags } from '../../cli/command'
import type { KitConfig } from '../../config/schema'
import { githubSecretsModel, sameEnvironment, secretLabel } from '../env/github-config'
import { setKey } from '../env/init'
import { type Destination, githubEnvironments, githubScopeDestination, missingEnvironment } from '../env/push'
import { parseDotenv, writeAtomic } from '../env/render'
import { ExitCode, KitError } from '../errors'
import { runPiped } from '../proc'
import { confirm } from '../prompt'
import { redact, registerSecret } from '../secrets'
import { ascToken } from '../stores/asc-token'

/**
 * Shared by `kit release setup android|ios`: read and write release secrets in the root `.env`, set
 * them as GitHub Actions secrets, and check the iOS ones against their services before they are stored.
 *
 * On GitHub a secret goes where `env.githubSecrets` puts it: every scope (the repo level, an
 * environment) with a secret that takes its value from the key, under that secret's name. A key the
 * config does not place goes to the repo level under its own name.
 */

/** One `gh secret set`: the `.env` key whose value is sent, the secret's name, and its environment. */
export interface GithubTarget {
  key: string
  name: string
  environment?: string
}

/** The secret names (any scope) called `key` that the config feeds from another `.env` key. */
function replacedBy(scopes: ReturnType<typeof githubSecretsModel>['scopes'], key: string): string[] {
  return scopes.flatMap((s) =>
    s.secrets.filter((x) => x.name === key && x.from && x.from !== key).map((x) => x.from!),
  )
}

/**
 * Keys `githubTargets` leaves out: no secret takes its value from the key, and a secret of that name
 * takes its value from `source`. Names only.
 */
export function githubDropped(
  config: KitConfig | undefined,
  keys: string[],
): { key: string; source: string }[] {
  const { scopes } = githubSecretsModel(config)
  const sent = new Set(githubTargets(config, keys).map((t) => t.key))
  return keys.flatMap((key) =>
    sent.has(key) ? [] : [{ key, source: [...new Set(replacedBy(scopes, key))].join(', ') }],
  )
}

/** `MATCH_GIT_URL: GitHub's MATCH_GIT_URL takes MATCH_GIT_URL_CI, not sent` for each key left out. */
export const skippedLines = (config: KitConfig | undefined, keys: string[]): string[] =>
  githubDropped(config, keys).map(
    (s) => `GitHub: ${s.key} not sent; the secret ${s.key} takes its value from ${s.source}`,
  )

export function githubTargets(config: KitConfig | undefined, keys: string[]): GithubTarget[] {
  const { scopes } = githubSecretsModel(config)
  return keys.flatMap((key) => {
    const placed = scopes.flatMap((s) =>
      s.secrets
        .filter((x) => x.from === key)
        .map((x) => ({ key, name: x.name, ...(s.environment ? { environment: s.environment } : {}) })),
    )
    if (placed.length) return placed
    // The config gives a secret of this name another source (`{ name: 'K', from: 'K_CI' }`): pushing the
    // key under its own name would overwrite the value CI uses.
    if (scopes.some((s) => s.secrets.some((x) => x.name === key && x.from && x.from !== key))) return []
    return [{ key, name: key }]
  })
}

const targetLabel = (t: GithubTarget): string => secretLabel(t.environment, t.name)

/** The targets by scope, repo level first, each with the destination that lists and sets it. */
function targetScopes(
  root: string,
  targets: GithubTarget[],
): { dest: Destination; targets: GithubTarget[] }[] {
  const environments = githubEnvironments(root)
  const names = [...new Set(targets.map((t) => t.environment))].sort((a, b) => Number(!!a) - Number(!!b))
  return names.map((environment) => {
    const mine = targets.filter((t) => t.environment === environment)
    const secrets = mine.map((t) => ({ name: t.name, from: t.key }))
    return { dest: githubScopeDestination(root, { environment, secrets }, environments), targets: mine }
  })
}

/**
 * Every environment the targets name must exist, and kit must be able to tell: it never creates one,
 * and `gh secret set --env` is not run against an environment it could not confirm.
 */
async function assertEnvironments(root: string, targets: GithubTarget[]): Promise<void> {
  const wanted = [...new Set(targets.flatMap((t) => (t.environment ? [t.environment] : [])))]
  if (!wanted.length) return
  const known = await githubEnvironments(root)()
  if (!known.ok) {
    throw new KitError(
      `Could not list the repo's GitHub environments: ${known.error ?? 'unknown error'}`,
      'env.githubSecrets places these secrets in environments; fix the gh login, or pass --no-github',
      ExitCode.precondition,
    )
  }
  const absent = wanted.find((e) => !known.names.some((n) => sameEnvironment(n, e)))
  if (absent) throw missingEnvironment(absent)
}

/** `.env` text, or '' when there is none. */
export function readDotenv(root: string): string {
  const file = join(root, '.env')
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

/** Non-empty values of `.env`. */
export function dotenvValues(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(parseDotenv(readDotenv(root), 'env'))) if (v.trim()) out[k] = v.trim()
  return out
}

/** Write `values` into `.env` (0600), keeping every other line. */
export function writeEnvSecrets(root: string, values: Record<string, string>): void {
  if (!Object.keys(values).length) return
  let text = readDotenv(root)
  for (const [k, v] of Object.entries(values)) text = setKey(text, k, v)
  if (!text.endsWith('\n')) text += '\n'
  writeAtomic(join(root, '.env'), text)
}

export interface GithubDecision {
  /** Set the secrets; undefined in a dry run that neither flag decided. */
  github: boolean | undefined
  /** Not asked: GitHub already has every secret and this run changes none. */
  present: boolean
  /** Not asked: the config feeds every one of these secrets from another key, so there is nothing to send. */
  none?: boolean
}

/** The secrets a run leaves in `.env`, and whether it writes a new value for any of them. */
export interface SecretState {
  root: string
  /** Where `env.githubSecrets` places each name; without it everything is repo level. */
  config?: KitConfig
  names: string[]
  changed: boolean
}

/**
 * Whether to set GitHub Actions secrets: `--github` / `--no-github` decide; otherwise kit asks in a
 * terminal (`--yes` answers yes) and skips elsewhere. It does not ask when GitHub already has every
 * secret by name and the run changes no value: GitHub cannot show a value, so a name is all there is
 * to compare. Fails early when gh is needed and missing.
 */
export async function decideGithub(
  flags: Flags,
  arg: boolean | undefined,
  what: string,
  state: SecretState,
): Promise<GithubDecision> {
  let github = arg
  if (github === undefined && !flags.dryRun && state.names.length) {
    if (!githubTargets(state.config, state.names).length) return { github: false, present: false, none: true }
  }
  if (github === undefined && !flags.dryRun) {
    if (!flags.interactive && !flags.yes) github = false
    else if (await githubHasAll(state)) return { github: false, present: true }
    else github = await confirm(flags, `Set ${what} as GitHub Actions secrets?`, { initial: true })
  }
  if (github && !Bun.which('gh')) {
    throw new KitError('gh not found', 'Install the GitHub CLI, or pass --no-github', ExitCode.config)
  }
  // Before anything is written: a missing environment must not leave `.env` ahead of GitHub.
  if (github) await assertEnvironments(state.root, githubTargets(state.config, state.names))
  return { github, present: false }
}

/** False when gh is missing or cannot list the secrets: the question is then asked as before. */
async function githubHasAll(state: SecretState): Promise<boolean> {
  if (state.changed || !state.names.length || !Bun.which('gh')) return false
  try {
    for (const { dest, targets } of targetScopes(state.root, githubTargets(state.config, state.names))) {
      const listed = await dest.list()
      if (!listed.ok || !targets.every((t) => listed.names.includes(t.name))) return false
    }
    return true
  } catch {
    // A missing environment: not all there. The push path reports it.
    return false
  }
}

/** The closing line about GitHub when a run set no secrets there. */
export const githubSkippedLine = (d: GithubDecision): string =>
  d.none
    ? 'GitHub Actions secrets not set: the config feeds each of them from another key, so there is nothing to send'
    : d.present
      ? 'GitHub Actions secrets already set (--github sets them again)'
      : 'GitHub Actions secrets not set (--github sets them)'

export interface GithubPush {
  /** What was set: `NAME`, or `environment/NAME`. */
  pushed: string[]
  /** What was not tried after a failure, the failed one first. */
  rest?: string[]
  /** First line of gh's failure. */
  error?: string
}

/** `gh secret set` for each value, on stdin, in the scope the config gives it; stops at the first failure. */
export async function pushGithub(
  root: string,
  values: Record<string, string>,
  config?: KitConfig,
): Promise<GithubPush> {
  const targets = githubTargets(config, Object.keys(values))
  const pushed: string[] = []
  const rest = () => targets.map(targetLabel).filter((l) => !pushed.includes(l))
  try {
    await assertEnvironments(root, targets)
  } catch (e) {
    return { pushed, rest: rest(), error: e instanceof Error ? e.message : String(e) }
  }
  for (const { dest, targets: mine } of targetScopes(root, targets)) {
    for (const t of mine) {
      const r = await dest.put(t.name, values[t.key]!)
      if (r.code !== 0) {
        return {
          pushed,
          rest: rest(),
          error: r.output.trim().split('\n')[0] || `gh secret set ${targetLabel(t)} failed (exit ${r.code})`,
        }
      }
      pushed.push(targetLabel(t))
    }
  }
  return { pushed }
}

/** Throws after everything else was reported: `.env` is written, GitHub is not complete. */
export function assertPushed(push: GithubPush): void {
  if (!push.error) return
  throw new KitError(
    `GitHub Actions secrets not fully set: ${push.error}`,
    `.env is written. Set the rest by hand: ${(push.rest ?? []).join(', ')}`,
  )
}

// ---- Play ---------------------------------------------------------------------------------------

/** A Google service-account JSON file as base64. */
export function playServiceAccount(file: string): string {
  if (!existsSync(file)) throw new KitError(`${file} not found`, undefined, ExitCode.usage)
  const bytes = readFileSync(file)
  if (!/"type"\s*:\s*"service_account"/.test(bytes.toString('utf8'))) {
    throw new KitError(
      `${file} is not a Google service-account JSON`,
      'Download the JSON key of the service account that has access to the app in Play Console',
      ExitCode.usage,
    )
  }
  return bytes.toString('base64')
}

// ---- App Store Connect --------------------------------------------------------------------------

export const ISSUER_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const KEY_ID_RE = /^[A-Z0-9]{8,12}$/

/** `AuthKey_<id>.p8` → `<id>`: the name Apple gives the download. */
export const keyIdFromFile = (file: string): string | undefined =>
  /^AuthKey_([A-Z0-9]+)\.p8$/.exec(basename(file))?.[1]

/** A `.p8` file as base64; fails unless it holds a private key. */
export function ascKeyFile(file: string): string {
  if (!existsSync(file)) throw new KitError(`${file} not found`, undefined, ExitCode.usage)
  const text = readFileSync(file, 'utf8')
  if (!text.includes('-----BEGIN PRIVATE KEY-----')) {
    throw new KitError(
      `${file} is not a .p8 private key`,
      'Use the AuthKey_<id>.p8 downloaded from App Store Connect (Users and Access → Integrations)',
      ExitCode.usage,
    )
  }
  return Buffer.from(text).toString('base64')
}

export type Verified = 'ok' | 'unreachable' | 'skipped'

const ASC_API = 'https://api.appstoreconnect.apple.com'

/**
 * Does App Store Connect accept the key? `ok`, or `unreachable` when the request itself fails (offline);
 * a rejection (401/403) throws, so a wrong key id or issuer never reaches `.env`.
 */
export async function verifyAscKey(keyId: string, issuerId: string, p8Base64: string): Promise<Verified> {
  let token: string
  try {
    token = ascToken(keyId, issuerId, Buffer.from(p8Base64, 'base64').toString('utf8'))
  } catch {
    throw new KitError('The .p8 is not a usable EC private key', undefined, ExitCode.usage)
  }
  registerSecret(token)
  const base = process.env.KIT_ASC_API_URL || ASC_API
  let res: Response
  try {
    res = await fetch(`${base}/v1/apps?limit=1`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    return 'unreachable'
  }
  if (res.status === 401 || res.status === 403) {
    throw new KitError(
      `App Store Connect rejected the API key (HTTP ${res.status})`,
      'Check the key id, the issuer id and that the .p8 belongs to them; the key needs App Manager access',
      ExitCode.config,
    )
  }
  return res.ok ? 'ok' : 'unreachable'
}

/** Can this machine read the match repo? Never prompts; a failure is reported, not fatal. */
export async function verifyMatchRepo(root: string, url: string): Promise<{ ok: boolean; error?: string }> {
  const r = await runPiped(['git', 'ls-remote', '--heads', url], {
    cwd: root,
    env: { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oConnectTimeout=10' },
  })
  if (r.code === 0) return { ok: true }
  return { ok: false, error: redact(r.stderr.trim().split('\n')[0] ?? `git ls-remote exit ${r.code}`) }
}

/** `MATCH_GIT_BASIC_AUTHORIZATION`: base64 of `user:token`. */
export const basicAuthorization = (user: string, token: string): string =>
  Buffer.from(`${user}:${token}`).toString('base64')
