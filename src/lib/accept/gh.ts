import { ExitCode, KitError } from '../errors'
import { runCapture } from '../proc'
import { DEFAULT_PATTERN } from './apply'

/** Options every `kit accept` command shares, and the environment GitHub Actions gives them. */
export const acceptArgs = {
  name: { type: 'string', required: true, description: 'Comment marker id: one sticky comment per name' },
  dir: { type: 'string', required: true, description: 'Repo-relative directory the artifact replaces' },
  artifact: { type: 'string', description: 'Artifact name (default: --name)' },
  title: { type: 'string', description: 'Heading and box label (default: --name)' },
  pattern: {
    type: 'string',
    description: `Regular expression each artifact-relative path must match (default ${DEFAULT_PATTERN})`,
  },
  replace: {
    type: 'boolean',
    description: "Delete the directory's tracked files before copying the artifact",
  },
} as const

export interface AcceptOptions {
  name: string
  dir: string
  artifact: string
  title: string
  pattern: string
  replace: boolean
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const usage = (message: string): KitError => new KitError(message, undefined, ExitCode.usage)

export function acceptOptions(args: {
  name?: string
  dir?: string
  artifact?: string
  title?: string
  pattern?: string
  replace?: boolean
}): AcceptOptions {
  const { name, dir } = args
  if (!name || !NAME.test(name)) throw usage('--name may only hold letters, digits, . _ and -')
  if (!dir) throw usage('--dir is required')
  const artifact = args.artifact || name
  if (!NAME.test(artifact)) throw usage('--artifact may only hold letters, digits, . _ and -')
  const title = args.title || name
  // The title lands in a Markdown line and a commit subject.
  // oxlint-disable-next-line no-control-regex -- control characters are exactly what is refused
  if (/[\u0000-\u001f\u007f]/.test(title) || title.length > 80)
    throw usage('--title must be one line of at most 80 characters')
  return {
    name,
    dir,
    artifact,
    title,
    pattern: args.pattern || DEFAULT_PATTERN,
    replace: args.replace === true,
  }
}

export interface AcceptEnv {
  repo: string
  server: string
  runId: string
  apiUrl: string
}

export function acceptEnv(env: Record<string, string | undefined> = process.env): AcceptEnv {
  const repo = env.GH_REPO ?? env.GITHUB_REPOSITORY
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new KitError(
      'GH_REPO is not set to owner/name',
      'Set GH_REPO to github.repository in the job env',
      ExitCode.config,
    )
  }
  if (!env.GH_TOKEN) throw new KitError('GH_TOKEN is not set', undefined, ExitCode.config)
  return {
    repo,
    server: (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, ''),
    runId: env.GITHUB_RUN_ID ?? '',
    apiUrl: env.GITHUB_API_URL || 'https://api.github.com',
  }
}

/** Run `gh`; stderr passes through (gh does not print its token). */
async function gh(args: readonly string[]): Promise<string> {
  const { code, stdout } = await runCapture(['gh', ...args])
  if (code !== 0) throw new KitError(`gh ${args.slice(0, 2).join(' ')} failed`, undefined, ExitCode.failed)
  return stdout
}

/** `gh api <path>` as one JSON document. */
export async function ghJson<T>(path: string): Promise<T> {
  return JSON.parse(await gh(['api', path])) as T
}

/** `gh api --paginate <path> --jq <filter>`: the filter prints one JSON object per line. */
export async function ghLines<T>(path: string, filter: string): Promise<T[]> {
  const out = await gh(['api', '--paginate', path, '--jq', filter])
  return out
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as T)
}

export async function ghWrite(method: 'POST' | 'PATCH', path: string, body: string): Promise<void> {
  await gh(['api', '-X', method, path, '-f', `body=${body}`, '--silent'])
}

export interface PrInfo {
  number: number
  state: string
  head_sha: string
  head_ref: string
  head_repo: string | null
  base_repo: string | null
}

export const PR_JQ =
  '{number, state, head_sha: .head.sha, head_ref: .head.ref, head_repo: .head.repo.full_name, base_repo: .base.repo.full_name}'

export const sameRepo = (a: string | null | undefined, repo: string): boolean =>
  typeof a === 'string' && a.toLowerCase() === repo.toLowerCase()

export interface StickyComment {
  id: number
  body: string
  user: string
}

/** The one sticky comment of `name` on a PR, written by github-actions[bot]. */
export async function findSticky(
  repo: string,
  pr: number,
  marker: string,
): Promise<StickyComment | undefined> {
  const comments = await ghLines<StickyComment>(
    `repos/${repo}/issues/${pr}/comments?per_page=100`,
    '.[] | {id, body, user: .user.login}',
  )
  return comments.find((c) => c.user === 'github-actions[bot]' && c.body.includes(marker))
}
