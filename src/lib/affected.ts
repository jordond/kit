import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import type { KitConfig } from '../config/schema'
import * as git from './git'
import { KIT_PACKAGE } from './kitref'
import { matchesPaths } from './targets'

/** The compare API lists at most this many files; at or past it the list is cut off. */
export const COMPARE_FILE_LIMIT = 300

export type AffectedReason = 'base-not-found' | 'head-is-base' | 'new-branch' | 'too-many-files'

export interface Changes {
  /** The ref or sha compared against; null when none was found. */
  base: string | null
  /** The base commit's sha, when known. */
  baseSha?: string
  /** Where the file list came from. */
  source: 'git' | 'github-api'
  /** Changed files, repo-relative, minus `affected.ignore`. Undefined when `reason` says every target counts. */
  files?: string[]
  /** Why every target counts as affected although no file picked it. */
  reason?: AffectedReason
  /** Notes for the caller to print (warning, then a dim hint). */
  warn?: string
  hint?: string
}

export interface ResolveOptions {
  /** Prefix of warnings (`--affected: `). */
  prefix?: string
  /** Verb in the warnings: `running` or `reporting`. */
  action?: string
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
}

/** What the GitHub Actions event says to compare against, or undefined to use the default base. */
export type EventBase = { base: string } | { newBranch: true } | undefined

/**
 * The default branch the running GitHub Actions event names (`repository.default_branch`), for
 * events with no base of their own (`workflow_dispatch`, `schedule`).
 */
export function eventDefaultBranch(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.GITHUB_ACTIONS !== 'true' || !env.GITHUB_EVENT_PATH) return undefined
  try {
    const name = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))?.repository?.default_branch
    return typeof name === 'string' && /^[A-Za-z0-9._/-]+$/.test(name) && !name.includes('..')
      ? name
      : undefined
  } catch {
    return undefined
  }
}

/** The base commit of the running GitHub Actions event (`GITHUB_EVENT_PATH`'s payload). */
export function eventBase(env: NodeJS.ProcessEnv = process.env): EventBase {
  if (env.GITHUB_ACTIONS !== 'true' || !env.GITHUB_EVENT_PATH) return undefined
  let event: Record<string, any>
  try {
    event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
  } catch {
    return undefined
  }
  const name = env.GITHUB_EVENT_NAME
  let sha: unknown
  if (name === 'pull_request' || name === 'pull_request_target') sha = event.pull_request?.base?.sha
  else if (name === 'push') sha = event.before
  else if (name === 'merge_group') sha = event.merge_group?.base_sha
  else return undefined
  if (typeof sha !== 'string' || !sha) return undefined
  return /^0+$/.test(sha) ? { newBranch: true } : { base: sha }
}

/** `affected.ignore` applied: changed files a target never sees. */
export function dropIgnored(root: string, config: KitConfig, files: string[]): string[] {
  const ignore = config.affected?.ignore ?? []
  return ignore.length ? files.filter((f) => !matchesPaths(root, ignore, f)) : files
}

/** The files that pin the kit version: the manifest and each package manager's lockfile, at the root and in `.kit/`. */
const PIN_FILES = [
  'package.json',
  'bun.lock',
  'bun.lockb',
  'pnpm-lock.yaml',
  'yarn.lock',
  'package-lock.json',
]
const PIN_PATHS = [...PIN_FILES, ...PIN_FILES.map((f) => `.kit/${f}`)]

/** Some target lists the `@jordond/kit` entry: only then does a pin change add it to the changed files. */
const listsKitEntry = (config: KitConfig): boolean =>
  Object.values(config.targets).some((t) => (t.paths ?? []).includes(KIT_PACKAGE))

/** A changed line (`+`/`-`, diff headers excluded) names the kit package. */
const namesKit = (lines: string[]): boolean => lines.some((l) => l.includes(KIT_PACKAGE))

/** The pin changed: a pin file is among `files` and a line naming kit changed (a binary lockfile counts as changed). */
async function gitPinChanged(root: string, fork: string, files: string[]): Promise<boolean> {
  const pins = files.filter((f) => PIN_PATHS.includes(f))
  if (!pins.length) return false
  if (pins.some((f) => f.endsWith('.lockb'))) return true
  try {
    return namesKit(await git.changedLines(root, fork, pins))
  } catch {
    return true
  }
}

type Compared = { files: string[]; patches: Map<string, string | undefined> } | { tooMany: true } | undefined

/** GitHub's compare of `base...head`: the changed files (a move under both paths), or undefined on any failure. */
async function compare(
  env: NodeJS.ProcessEnv,
  base: string,
  head: string,
  f: typeof fetch,
): Promise<Compared> {
  const repo = env.GITHUB_REPOSITORY
  const token = env.GITHUB_TOKEN || env.GH_TOKEN
  if (!repo || !token) return undefined
  const api = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '')
  try {
    const res = await f(`${api}/repos/${repo}/compare/${encodeURIComponent(base)}...${head}`, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
      },
    })
    if (!res.ok) return undefined
    const body = (await res.json()) as {
      files?: { filename?: string; previous_filename?: string; patch?: string }[]
    }
    if (!Array.isArray(body.files)) return undefined
    if (body.files.length >= COMPARE_FILE_LIMIT) return { tooMany: true }
    const names = body.files.flatMap((x) => [x.filename, x.previous_filename])
    const patches = new Map(body.files.flatMap((x) => (x.filename ? [[x.filename, x.patch] as const] : [])))
    return { files: [...new Set(names.filter((n): n is string => !!n))].sort(), patches }
  } catch {
    return undefined
  }
}

const SHA = /^[0-9a-f]{40}$/

/**
 * The files `--affected` and `kit affected` select by: from git when the base is in the local
 * history, else (GitHub Actions, shallow clone) from the compare API. With no `base`, a GitHub
 * Actions event names it: the PR's base, a push's `before`, a merge group's base. Any other event
 * (a run started by hand) falls back to the payload's default branch when no local default base exists.
 */
export async function resolveChanges(
  root: string,
  config: KitConfig,
  base: string | undefined,
  opts: ResolveOptions = {},
): Promise<Changes> {
  const env = opts.env ?? process.env
  const prefix = opts.prefix ?? ''
  const action = opts.action ?? 'reporting'
  const event = base === undefined ? eventBase(env) : undefined
  if (event && 'newBranch' in event) {
    return {
      base: null,
      source: 'git',
      reason: 'new-branch',
      warn: `${prefix}a new branch has no commit to compare from; ${action} every target`,
    }
  }
  const given = base ?? (event && 'base' in event ? event.base : undefined)
  const changed = await git.changedFiles(root, given).catch(() => undefined)
  if (changed) {
    const baseSha = await git.resolveSha(changed.base, root)
    if (!given && changed.headIsBase && !changed.files.length) {
      return {
        base: changed.base,
        baseSha,
        source: 'git',
        reason: 'head-is-base',
        warn: `${prefix}HEAD is the base (${changed.base}) and nothing is uncommitted; ${action} every target`,
        hint: '  › For push builds pass --base HEAD~1, or the previous release tag',
      }
    }
    const files = [...dropIgnored(root, config, changed.files)]
    if (listsKitEntry(config) && (await gitPinChanged(root, changed.fork, changed.files))) {
      files.push(KIT_PACKAGE)
    }
    return { base: changed.base, baseSha, source: 'git', files }
  }

  // No base of its own (workflow_dispatch) and no local default base: the payload's default branch.
  const apiBase = given ?? (event === undefined ? eventDefaultBranch(env) : undefined)
  const label = given ? `base "${given}"` : 'no base (origin/HEAD, origin/main, main)'
  if (apiBase && env.GITHUB_ACTIONS === 'true') {
    const head = await git.headSha(root).catch(() => undefined)
    const hasToken = !!(env.GITHUB_TOKEN || env.GH_TOKEN)
    const result =
      head && env.GITHUB_REPOSITORY && hasToken
        ? await compare(env, apiBase.replace(/^origin\//, ''), head, opts.fetch ?? fetch)
        : undefined
    const baseSha = SHA.test(apiBase) ? apiBase : undefined
    if (result && 'tooMany' in result) {
      return {
        base: apiBase,
        baseSha,
        source: 'github-api',
        reason: 'too-many-files',
        warn: `${prefix}${COMPARE_FILE_LIMIT} or more files changed, more than the GitHub compare lists; ${action} every target`,
      }
    }
    if (result) {
      const top = await git.showPrefix(root).catch(() => '')
      const rel = (f: string) => (top ? posix.relative(top, f) : f)
      const all = result.files.map(rel)
      const files = [...dropIgnored(root, config, all)]
      // A pin file with no `patch` (binary, or too large for the API) counts as changed.
      const pin = [...result.patches].some(
        ([name, patch]) =>
          PIN_PATHS.includes(rel(name)) &&
          (patch === undefined || namesKit(patch.split('\n').filter((l) => /^[+-]/.test(l)))),
      )
      if (pin && listsKitEntry(config)) files.push(KIT_PACKAGE)
      return { base: apiBase, baseSha, source: 'github-api', files }
    }
    return {
      base: null,
      source: 'git',
      reason: 'base-not-found',
      warn: `${prefix}${label} not found${hasToken ? ' and the GitHub compare failed' : ''}; ${action} every target`,
      hint: hasToken
        ? undefined
        : '  › Fetch the base (actions/checkout fetch-depth: 0), or set GH_TOKEN: ${{ github.token }} so kit asks the GitHub compare API',
    }
  }
  return {
    base: null,
    source: 'git',
    reason: 'base-not-found',
    warn: `${prefix}${label} not found; ${action} every target`,
    hint: (await git.isShallow(root).catch(() => false))
      ? '  › Shallow clone: fetch the base (fetch-depth: 0, or git fetch --unshallow)'
      : undefined,
  }
}
