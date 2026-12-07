import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KitConfig } from '../../config/schema'
import { runPiped } from '../proc'
import { LEGACY, onGitHubActions, platformReleaseSecrets, RETIRED, releaseSecrets } from '../release/creds'
import { githubSecretsModel, secretLabel } from './github-config'
import { githubDestination, githubEnvironments } from './push'

/**
 * Do the repo's GitHub Actions secrets hold every name CI needs, where CI reads it? Names only:
 * `gh` never returns values.
 *
 * Expected, strictest first:
 * - `env.githubSecrets` in its object form places each name: `repo` names at the repo level (an org
 *   secret shared with the repo counts), an environment's names in that environment.
 * - A job that calls mobile-distribute.yml needs the secrets it passes (the release secrets, and
 *   `APP_DOTENV`) in the environment it runs in: the caller's `environment` input, and `production`
 *   when it can reach prod. A repo or org secret reaches every job, so it counts too.
 * - Anything else may sit in any scope: the list form of `env.githubSecrets`, and the release
 *   secrets (PLAN §9.5) of a repo whose workflow runs `kit release` itself. A repo that releases
 *   only from a laptop needs none of them on GitHub.
 *
 * Where a secret is kept does not change what the caller writes: mobile-distribute.yml's job gets a
 * secret, an environment's included, only when the calling job names it under `secrets:` (or passes
 * `secrets: inherit`). The caller's own value is empty for a secret kept in an environment; the
 * environment's value replaces it in the job. A release secret the caller leaves out is `unpassed`.
 */

/** The secret mobile-distribute.yml writes to `.env` before kit runs. */
export const APP_DOTENV = 'APP_DOTENV'

/** One job that calls mobile-distribute.yml. */
export interface DistributeCall {
  /** Environments the job can run in; `undefined` is a run with no environment. */
  environments: (string | undefined)[]
  /**
   * The workflow secrets the call passes, each with the repo secret it reads
   * (`APP_DOTENV: ${{ secrets.MYAPP_ENV }}` → `{ APP_DOTENV: 'MYAPP_ENV' }`); `inherit` passes every
   * secret the job can see under its own name.
   */
  secrets: Record<string, string> | 'inherit'
  /** Platforms a build-and-upload run can be for (`mobile` = both); none when `operation` is promote or rollout. */
  releases: ('ios' | 'android')[]
}

export interface WorkflowInfo {
  /** Does any workflow release with kit (call mobile-distribute.yml, or run `kit release`)? */
  releases: boolean
  calls: DistributeCall[]
}

export interface GithubNeed {
  /** Undefined: the repo level. */
  environment?: string
  names: string[]
}

export interface GithubExpected {
  /** Every expected name once, config order first. */
  required: string[]
  optional: string[]
  /** Config placements: the name must be in exactly this scope. */
  placed: GithubNeed[]
  /** What a mobile-distribute job reads: its environment, the repo or the org satisfies it. */
  needs: GithubNeed[]
  /** Names any scope satisfies. */
  anywhere: string[]
}

/** What `gh` listed, by scope. */
export interface GithubPresent {
  repo: string[]
  /** Org secrets shared with the repo. */
  org?: string[]
  /** Every environment that exists, with its secret names. */
  environments?: Record<string, string[]>
}

export interface GithubScopeCheck {
  /** Undefined: the repo level. */
  environment?: string
  expected: string[]
  missing: string[]
}

export interface GithubSecretsCheck {
  status: 'ok' | 'missing' | 'skipped'
  /** Why the comparison didn't run (no gh, not authenticated, on GitHub Actions, nothing expected). */
  reason?: string
  /** `NAME` at the repo level, `environment/NAME` in an environment. */
  expected: string[]
  missing: string[]
  /** Optional names (SENTRY_AUTH_TOKEN) that are absent: a warning, not a failure. */
  optionalMissing: string[]
  /** Old or retired names still present: delete them once CI uses the canonical ones. */
  stale: string[]
  /** Repo-level copies of secrets the config places in environments only. */
  staleRepo: string[]
  /** Expected environments the repo does not have. */
  missingEnvironments: string[]
  /**
   * Release secrets a mobile-distribute.yml caller does not name under `secrets:`. The job gets them
   * empty wherever they are kept, an environment included.
   */
  unpassed: string[]
  scopes: GithubScopeCheck[]
}

/** A GitHub expression, as `plainExpressions` leaves it (`$inputs.track`) or as written. */
const isExpression = (v: unknown): boolean => typeof v === 'string' && v.trimStart().startsWith('$')
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** The environments a mobile-distribute.yml call can run in, from its `with:` inputs. */
function callEnvironments(inputs: Record<string, unknown>): (string | undefined)[] {
  const { operation, track, environment } = inputs
  // The workflow's rule: a rollout and a prod track run in `production`; the rest in `environment`.
  const prodOnly = text(operation).toLowerCase() === 'rollout' || text(track).toLowerCase() === 'prod'
  const prod = prodOnly || isExpression(operation) || isExpression(track)
  const out: (string | undefined)[] = prod ? ['production'] : []
  // An `environment` computed at run time cannot be checked here.
  if (!prodOnly && !isExpression(environment)) out.push(text(environment) || undefined)
  return out
}

/** The platforms a call can build and upload for, from its `with:` inputs. */
function callReleases(inputs: Record<string, unknown>): ('ios' | 'android')[] {
  const { operation, platform } = inputs
  // promote and rollout read fewer secrets; only a release (the default) reads them all.
  if (text(operation) && !isExpression(operation) && text(operation).toLowerCase() !== 'release') return []
  const p = text(platform).toLowerCase()
  if (p === 'ios' || p === 'android') return [p]
  if (p === 'mobile') return ['android', 'ios']
  return isExpression(platform) ? ['ios', 'android'] : []
}

/**
 * `${{ inputs.track }}` → `$inputs.track`. An expression inside a flow mapping
 * (`with: { track: ${{ inputs.track }} }`) is not YAML: parsers disagree on it, and some drop the
 * file. A plain `$…` scalar parses everywhere and still reads as an expression here.
 */
export const plainExpressions = (yaml: string): string =>
  yaml.replace(/\$\{\{(.*?)\}\}/g, (_, inner: string) => `$${inner.replace(/[^A-Za-z0-9_.-]+/g, '')}`)

/** `${{ secrets.NAME }}` → `NAME`; undefined when the value is anything else. */
const secretSource = (v: unknown): string | undefined =>
  typeof v === 'string' ? /\bsecrets\.([A-Za-z_][A-Za-z0-9_]*)/.exec(v)?.[1] : undefined

/** Every job in `.github/workflows` that calls mobile-distribute.yml. A file that does not parse adds none. */
export function distributeCalls(root: string): DistributeCall[] {
  const calls: DistributeCall[] = []
  for (const body of workflowTexts(root)) {
    if (!/mobile-distribute\.ya?ml/.test(body)) continue
    let doc: unknown
    try {
      doc = Bun.YAML.parse(plainExpressions(body))
    } catch {
      continue
    }
    const jobs = (doc as { jobs?: unknown } | null)?.jobs
    if (!jobs || typeof jobs !== 'object') continue
    for (const job of Object.values(jobs as Record<string, unknown>)) {
      const j = job as { uses?: unknown; with?: unknown; secrets?: unknown } | null
      if (typeof j?.uses !== 'string' || !/mobile-distribute\.ya?ml/.test(j.uses)) continue
      const inputs = j.with && typeof j.with === 'object' ? (j.with as Record<string, unknown>) : {}
      const secrets =
        j.secrets === 'inherit'
          ? ('inherit' as const)
          : j.secrets && typeof j.secrets === 'object'
            ? Object.fromEntries(
                Object.entries(j.secrets).map(([input, v]) => [input, secretSource(v) ?? input]),
              )
            : {}
      calls.push({ environments: callEnvironments(inputs), secrets, releases: callReleases(inputs) })
    }
  }
  return calls
}

function workflowTexts(root: string): string[] {
  const dir = join(root, '.github', 'workflows')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((f) => readFileSync(join(dir, f), 'utf8'))
}

const RELEASES = /mobile-distribute\.yml|\bkit\s+release\b/

/** Does any workflow under .github/workflows release with kit? */
export function workflowsRelease(root: string): boolean {
  return workflowTexts(root).some((t) => RELEASES.test(t))
}

export function workflowInfo(root: string): WorkflowInfo {
  return { releases: workflowsRelease(root), calls: distributeCalls(root) }
}

/**
 * Release secrets a mobile-distribute.yml caller needs for the platforms it can release and does not
 * name under `secrets:`. Decided from the workflow files alone: no scope a secret is kept in makes up
 * for a name the caller leaves out.
 */
export function unpassedSecrets(config: KitConfig, calls: DistributeCall[]): string[] {
  const out: string[] = []
  for (const call of calls) {
    if (call.secrets === 'inherit') continue
    for (const platform of call.releases) {
      for (const n of platformReleaseSecrets(config, platform)) {
        if (!Object.hasOwn(call.secrets, n) && !out.includes(n)) out.push(n)
      }
    }
  }
  return out
}

/** `true`: a workflow releases, with nothing known about where its jobs run. */
export function expectedGithubSecrets(
  config: KitConfig,
  workflows: boolean | WorkflowInfo = true,
): GithubExpected {
  const info: WorkflowInfo = typeof workflows === 'boolean' ? { releases: workflows, calls: [] } : workflows
  const r = info.releases ? releaseSecrets(config) : { required: [], ci: [], optional: [] }
  const release = [...new Set([...r.required, ...r.ci])]
  const model = githubSecretsModel(config)
  const configured = model.scopes.map((s) => ({
    ...(s.environment ? { environment: s.environment } : {}),
    names: s.secrets.map((x) => x.name),
  }))
  const placed = model.legacy ? [] : configured

  // Per environment a call can run in: the release secrets and APP_DOTENV it passes.
  const needs: GithubNeed[] = []
  for (const call of info.calls) {
    // What the reusable workflow reads decides whether kit expects it; the repo secret behind it is the name checked.
    const names =
      call.secrets === 'inherit'
        ? release
        : Object.entries(call.secrets)
            .filter(([input]) => input === APP_DOTENV || release.includes(input))
            .map(([, name]) => name)
    for (const environment of names.length ? call.environments : []) {
      let need = needs.find((n) => n.environment === environment)
      if (!need) needs.push((need = { ...(environment ? { environment } : {}), names: [] }))
      for (const n of names) if (!need.names.includes(n)) need.names.push(n)
    }
  }

  const located = new Set([...placed, ...needs].flatMap((n) => n.names))
  const anywhere = [
    ...new Set([...(model.legacy ? configured.flatMap((c) => c.names) : []), ...release]),
  ].filter((n) => !located.has(n))
  const required = [...new Set([...configured.flatMap((c) => c.names), ...release, ...located])]
  return { required, optional: r.optional.filter((n) => !required.includes(n)), placed, needs, anywhere }
}

/** `present` as a list is the repo level alone. */
export function compareGithubSecrets(
  expected: GithubExpected,
  present: GithubPresent | string[],
): Omit<GithubSecretsCheck, 'reason' | 'unpassed'> {
  const p: GithubPresent = Array.isArray(present) ? { repo: present } : present
  const repo = new Set(p.repo)
  const org = new Set(p.org ?? [])
  const environments = new Map(
    Object.entries(p.environments ?? {}).map(([k, v]) => [k.toLowerCase(), new Set(v)]),
  )
  const inEnvironment = (env: string, n: string) => environments.get(env.toLowerCase())?.has(n) ?? false
  const shared = (n: string) => repo.has(n) || org.has(n)
  const all = new Set([...repo, ...org, ...[...environments.values()].flatMap((s) => [...s])])

  const scopes: GithubScopeCheck[] = []
  const scopeOf = (environment: string | undefined): GithubScopeCheck => {
    let s = scopes.find((x) => x.environment === environment)
    if (!s) scopes.push((s = { ...(environment ? { environment } : {}), expected: [], missing: [] }))
    return s
  }
  const expect = (environment: string | undefined, name: string, ok: boolean) => {
    const s = scopeOf(environment)
    if (s.expected.includes(name)) return
    s.expected.push(name)
    if (!ok) s.missing.push(name)
  }
  // The repo level reads first; a config placement wins over a job's looser need for the same pair.
  if (expected.anywhere.length || [...expected.placed, ...expected.needs].some((n) => !n.environment)) {
    scopeOf(undefined)
  }
  for (const { environment, names } of expected.placed) {
    for (const n of names) expect(environment, n, environment ? inEnvironment(environment, n) : shared(n))
  }
  for (const { environment, names } of expected.needs) {
    for (const n of names)
      expect(environment, n, shared(n) || (!!environment && inEnvironment(environment, n)))
  }
  for (const n of expected.anywhere) expect(undefined, n, all.has(n))

  const placedIn = (n: string, env: boolean) =>
    expected.placed.some((x) => !!x.environment === env && x.names.includes(n))
  const neededAtRepo = (n: string) => expected.needs.some((x) => !x.environment && x.names.includes(n))
  const staleRepo = [...repo]
    .filter((n) => placedIn(n, true) && !placedIn(n, false) && !neededAtRepo(n))
    .sort()
  const missingEnvironments = p.environments
    ? scopes.flatMap((s) =>
        s.environment && !environments.has(s.environment.toLowerCase()) ? [s.environment] : [],
      )
    : []
  const labels = (pick: (s: GithubScopeCheck) => string[]) =>
    scopes.flatMap((s) => pick(s).map((n) => secretLabel(s.environment, n)))
  const missing = labels((s) => s.missing)
  return {
    status: missing.length ? 'missing' : 'ok',
    expected: labels((s) => s.expected),
    missing,
    optionalMissing: expected.optional.filter((n) => !all.has(n)),
    stale: [...all].filter((n) => Object.hasOwn(LEGACY, n) || RETIRED.includes(n)).sort(),
    staleRepo,
    missingEnvironments,
    scopes,
  }
}

async function ghJson(root: string, args: string[]): Promise<unknown> {
  const r = await runPiped(['gh', ...args], { cwd: root })
  if (r.code !== 0) return undefined
  try {
    return JSON.parse(r.stdout)
  } catch {
    return undefined
  }
}

/** `[{ name }]` → names; anything else → none. */
const nameList = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.map((x) => (x as { name?: unknown })?.name).filter((n): n is string => typeof n === 'string')
    : []

/** `{ [key]: [{ name }] }` → names. */
const names = (v: unknown, key: string): string[] =>
  v && typeof v === 'object' && !Array.isArray(v) ? nameList((v as Record<string, unknown>)[key]) : []

export function skippedGithub(
  reason: string,
  expected: string[] = [],
  unpassed: string[] = [],
): GithubSecretsCheck {
  return {
    status: 'skipped',
    reason,
    expected,
    missing: [],
    optionalMissing: [],
    stale: [],
    staleRepo: [],
    missingEnvironments: [],
    unpassed,
    scopes: [],
  }
}

export async function checkGithubSecrets(root: string, config: KitConfig): Promise<GithubSecretsCheck> {
  const info = workflowInfo(root)
  const expected = expectedGithubSecrets(config, info)
  // Read from the workflow files, so it is reported when gh can say nothing too.
  const unpassed = unpassedSecrets(config, info.calls)
  const skipped = (reason: string) => skippedGithub(reason, expected.required, unpassed)
  const compare = (present: GithubPresent) => ({ ...compareGithubSecrets(expected, present), unpassed })
  if (!expected.required.length && !expected.optional.length) return skipped('no GitHub secrets expected')
  // A job's token can't list repo secrets, and the job's env already shows what it was given.
  if (onGitHubActions()) return skipped('running on GitHub Actions')
  if (!Bun.which('gh')) return skipped('gh not installed')
  const listed = await githubDestination(root, []).list()
  if (!listed.ok) return skipped(`gh secret list failed: ${listed.error ?? 'unknown error'}`)

  // The repo list alone settles it when no name belongs to an environment and none is absent.
  const scoped = [...expected.placed, ...expected.needs].some((n) => n.environment)
  const absent = expected.required.some((n) => !listed.names.includes(n))
  if (!scoped && !absent) return compare({ repo: listed.names })

  const [known, org] = await Promise.all([
    githubEnvironments(root)(),
    ghJson(root, ['api', 'repos/{owner}/{repo}/actions/organization-secrets']),
  ])
  // Without the environments, a name placed in one cannot be told from a missing one.
  if (!known.ok && scoped) return skipped(`gh could not list environments: ${known.error ?? 'unknown error'}`)
  const perEnv = await Promise.all(
    known.names.map(async (env) => {
      const listed = await ghJson(root, ['secret', 'list', '--env', env, '--json', 'name'])
      return [env, Array.isArray(listed) ? nameList(listed) : undefined] as const
    }),
  )
  // A list gh refused (a read-only login) is unknown, not empty.
  const unlisted = perEnv.flatMap(([env, secrets]) => (secrets ? [] : [env]))
  if (unlisted.length) return skipped(`gh could not list the secrets of environment ${unlisted.join(', ')}`)
  return compare({
    repo: listed.names,
    org: names(org, 'secrets'),
    ...(known.ok
      ? { environments: Object.fromEntries(perEnv.map(([env, secrets]) => [env, secrets ?? []])) }
      : {}),
  })
}
