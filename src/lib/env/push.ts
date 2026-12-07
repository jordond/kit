import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KitConfig } from '../../config/schema'
import { parseSecretNames, wrangler, wranglerSecretPut } from '../cloudflare'
import { parseEnvKeys } from '../dotenv'
import { ExitCode, KitError } from '../errors'
import { runPiped } from '../proc'
import { type PipeResult, pipeSecret, redact } from '../secrets'
import { type GithubScope, sameEnvironment, secretLabel, secretValue } from './github-config'
import type { EnvValues } from './schema'
import { workerSecrets } from './worker-secrets'

/**
 * Push secrets to their remotes (ported from brewd `lib/env.ts` pushSecrets/pushGithubSecrets and
 * WhaleSay `_lib/wrangler-push.ts`): `wrangler secret put` per `env.workerSecrets[target]`, and
 * `gh secret set` for `env.githubSecrets` (`--env <name>` for an environment's secrets). Values go on
 * stdin, never argv.
 *
 * Split in two so the command can show a summary and confirm once between them:
 * - `planPush` lists what is already set remotely (read-only) and classifies each key.
 * - `executePush` pushes the planned keys and stops at the first failure, so a bad credential
 *   doesn't fan out into N identical errors.
 * A remote whose list fails is skipped unless `proceedOnListFailure` (`--yes`): kit can't tell
 * what it would overwrite.
 */

export const GITHUB = 'github'

export interface ListResult {
  ok: boolean
  names: string[]
  /** First line of the failure, redacted. */
  error?: string
  /** Never push past this failure, `--yes` included. */
  blocking?: boolean
}

export interface Destination {
  /** Target name, or `github`. */
  name: string
  /** GitHub environment the keys belong to; unset for a worker and the repo level. */
  environment?: string
  /** Wrangler environment (`wrangler --env`) a worker's keys belong to; unset is the default one. */
  workerEnv?: string
  keys: string[]
  /** Keys in `keys` that may have no value: skipped with a note, not as an empty one. */
  optional?: string[]
  /** The value sent for `key`; default `values[key]`. */
  value?(key: string, values: EnvValues): string | undefined
  list(): Promise<ListResult>
  put(key: string, value: string): Promise<PipeResult>
}

export type PlanStatus =
  | 'new'
  | 'overwrite'
  | 'unknown'
  | 'skipped-empty'
  | 'skipped-optional'
  | 'list-failed'

export interface PlannedDestination {
  destination: Destination
  listError?: string
  items: { key: string; status: PlanStatus }[]
}

export type PushStatus =
  | 'pushed'
  | 'skipped-empty'
  | 'skipped-optional'
  | 'list-failed'
  | 'failed'
  | 'not-run'

export interface PushOutcome {
  destination: string
  /** GitHub environment, when the secret is an environment's. */
  environment?: string
  /** Wrangler environment, when the secret was pushed to a named one. */
  workerEnv?: string
  key: string
  status: PushStatus
  /** Redacted child output on failure. */
  output?: string
}

/** `production/KEY` for an environment's secret, else the key. */
export const keyLabel = (dest: Destination, key: string): string => secretLabel(dest.environment, key)

const valueOf = (dest: Destination, key: string, values: EnvValues): string | undefined =>
  dest.value ? dest.value(key, values) : values[key]

export async function planPush(
  dest: Destination,
  values: EnvValues,
  opts: { proceedOnListFailure?: boolean } = {},
): Promise<PlannedDestination> {
  const listed = await dest.list()
  if (!listed.ok && (listed.blocking || !opts.proceedOnListFailure)) {
    return {
      destination: dest,
      listError: listed.error,
      items: dest.keys.map((key) => ({ key, status: 'list-failed' })),
    }
  }
  const existing = new Set(listed.names)
  return {
    destination: dest,
    ...(listed.ok ? {} : { listError: listed.error }),
    items: dest.keys.map((key) => ({
      key,
      status: !valueOf(dest, key, values)
        ? dest.optional?.includes(key)
          ? 'skipped-optional'
          : 'skipped-empty'
        : !listed.ok
          ? 'unknown'
          : existing.has(key)
            ? 'overwrite'
            : 'new',
    })),
  }
}

const pushable = (s: PlanStatus) => s === 'new' || s === 'overwrite' || s === 'unknown'

export async function executePush(
  plans: PlannedDestination[],
  values: EnvValues,
  onPush: (dest: string, key: string) => void = () => {},
): Promise<PushOutcome[]> {
  const out: PushOutcome[] = []
  let failed = false
  for (const plan of plans) {
    const destination = plan.destination.name
    const environment = plan.destination.environment
    const workerEnv = plan.destination.workerEnv
    const base = {
      destination,
      ...(environment ? { environment } : {}),
      ...(workerEnv ? { workerEnv } : {}),
    }
    for (const { key, status } of plan.items) {
      if (!pushable(status)) {
        out.push({ ...base, key, status: status as 'skipped-empty' | 'skipped-optional' | 'list-failed' })
        continue
      }
      if (failed) {
        out.push({ ...base, key, status: 'not-run' })
        continue
      }
      onPush(destination, keyLabel(plan.destination, key))
      const r = await plan.destination.put(key, valueOf(plan.destination, key, values) ?? '')
      if (r.code !== 0) {
        failed = true
        out.push({ ...base, key, status: 'failed', output: redact(r.output) })
        continue
      }
      out.push({ ...base, key, status: 'pushed' })
    }
  }
  return out
}

const firstLine = (s: string) => redact(s.trim().split('\n')[0] ?? '')

async function capture(
  cmd: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return runPiped(cmd, { cwd })
}

/** A worker target's secrets via wrangler, run from the target's dir. */
export function workerDestination(
  root: string,
  config: KitConfig,
  target: string,
  workerEnv?: string,
): Destination {
  const envArgs = workerEnv ? ['--env', workerEnv] : []
  if (!config.env?.workerSecrets?.[target]) {
    const known = Object.keys(config.env?.workerSecrets ?? {})
    throw new KitError(
      `No env.workerSecrets for "${target}"`,
      known.length ? `Targets with secrets: ${known.join(', ')}` : 'Add env.workerSecrets in kit.config.ts',
      ExitCode.usage,
    )
  }
  const secrets = workerSecrets(config, target)
  return {
    name: target,
    ...(workerEnv ? { workerEnv } : {}),
    keys: secrets.map((s) => s.name),
    optional: secrets.filter((s) => s.optional).map((s) => s.name),
    async list() {
      const w = wrangler(root, config, target, 'secret', 'list', '--format', 'json', ...envArgs)
      const r = await capture(w.cmd, w.cwd)
      if (r.code !== 0) return { ok: false, names: [], error: firstLine(r.stderr || r.stdout) }
      return { ok: true, names: parseSecretNames(r.stdout) }
    },
    put(key, value) {
      return wranglerSecretPut(wrangler(root, config, target, 'secret', 'put', key, ...envArgs), value)
    },
  }
}

/** GitHub Actions secrets via `gh`, run from the repo root (gh infers the repo from its remote). */
export function githubDestination(root: string, keys: string[]): Destination {
  return {
    name: GITHUB,
    keys,
    async list() {
      const r = await capture(['gh', 'secret', 'list', '--json', 'name'], root)
      if (r.code !== 0) return { ok: false, names: [], error: firstLine(r.stderr || r.stdout) }
      return { ok: true, names: parseSecretNames(r.stdout) }
    },
    put(key, value) {
      // gh uses stdin verbatim; a trailing newline would corrupt a token.
      return pipeSecret(['gh', 'secret', 'set', key], value, { cwd: root })
    },
  }
}

/** The repo's GitHub environments by name. One `gh api` call, shared by every destination of a run. */
export function githubEnvironments(root: string): () => Promise<ListResult> {
  let cached: Promise<ListResult> | undefined
  const load = async (): Promise<ListResult> => {
    const r = await capture(['gh', 'api', 'repos/{owner}/{repo}/environments?per_page=100'], root)
    if (r.code !== 0) return { ok: false, names: [], error: firstLine(r.stderr || r.stdout) }
    try {
      const doc = JSON.parse(r.stdout) as { environments?: unknown }
      return { ok: true, names: parseSecretNames(JSON.stringify(doc?.environments ?? [])) }
    } catch {
      return { ok: false, names: [], error: 'gh api returned no JSON' }
    }
  }
  return () => (cached ??= load())
}

/**
 * One scope of `env.githubSecrets`: the repo level, or an environment (`gh secret set NAME --env ENV`).
 * An environment must exist already: kit never creates one, because whoever creates an environment
 * sets its protection rules. When kit cannot tell whether it exists, nothing is pushed there.
 */
export function githubScopeDestination(
  root: string,
  scope: GithubScope,
  environments: () => Promise<ListResult> = githubEnvironments(root),
): Destination {
  const { environment } = scope
  const repo = githubDestination(
    root,
    scope.secrets.map((s) => s.name),
  )
  const value: Destination['value'] = (key, values) => {
    const secret = scope.secrets.find((s) => s.name === key)
    return secret ? secretValue(secret, values, envFileKeys(root)) : undefined
  }
  if (!environment) return { ...repo, value }
  return {
    ...repo,
    environment,
    value,
    async list() {
      const known = await environments()
      if (!known.ok) return { ok: false, names: [], error: known.error, blocking: true }
      if (!known.names.some((n) => sameEnvironment(n, environment))) throw missingEnvironment(environment)
      const r = await capture(['gh', 'secret', 'list', '--env', environment, '--json', 'name'], root)
      if (r.code !== 0) return { ok: false, names: [], error: firstLine(r.stderr || r.stdout) }
      return { ok: true, names: parseSecretNames(r.stdout) }
    },
    put(key, v) {
      return pipeSecret(['gh', 'secret', 'set', key, '--env', environment], v, { cwd: root })
    },
  }
}

/** Keys the root `.env` sets, read when asked: `kit env rotate` plans before it rewrites the file. */
function envFileKeys(root: string): string[] {
  const file = join(root, '.env')
  return existsSync(file) ? parseEnvKeys(readFileSync(file, 'utf8')) : []
}

export function missingEnvironment(environment: string): KitError {
  return new KitError(
    `GitHub environment "${environment}" does not exist`,
    "Create it under the repo's Settings → Environments, then run again. kit does not create environments: whoever creates one sets its protection rules",
    ExitCode.precondition,
  )
}
