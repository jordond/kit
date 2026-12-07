import type { Check } from './checks'

/**
 * Tooling a repo wrote before kit covered it, found by a statement of fact about one file. Each rule
 * is pure over the file's text; `kit doctor` only warns and never deletes (no `fix`).
 */

/** A Gemfile with no gem in it: `source` lines, comments and blanks only. */
export function emptyGemfile(text: string): boolean {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .every((l) => /^source\s/.test(l))
}

const REAL_PACKAGE_KEYS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
  'workspaces',
  'bin',
  'main',
  'module',
  'exports',
  'files',
]

const ECHO_ONLY =
  /^(?:echo(?:\s+(?:'[^']*'|"[^"$`]*"|[\w.,:/-]+))*|true|:|exit 0)(?:\s*&&\s*(?:exit 0|true))?$/

/** A package.json that holds nothing but scripts that only echo: a placeholder, not a package. */
export function stubPackage(pkg: unknown): boolean {
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return false
  const p = pkg as Record<string, unknown>
  if (REAL_PACKAGE_KEYS.some((k) => p[k] !== undefined)) return false
  const scripts = p.scripts
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return false
  const values = Object.values(scripts as Record<string, unknown>)
  return values.length > 0 && values.every((v) => typeof v === 'string' && ECHO_ONLY.test(v.trim()))
}

const SETUP_USES = 'jordond/kit/.github/actions/setup@'

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

const setsWorkingDirectory = (o: Record<string, unknown>): boolean =>
  isRecord(o.defaults) && isRecord(o.defaults.run) && !!o.defaults.run['working-directory']

/** The `bun install` a step runs, as the directory it installs in; undefined when it is anything else. */
function installedIn(step: Record<string, unknown>): '.' | '.kit' | undefined {
  if (typeof step.run !== 'string') return undefined
  const run = step.run.trim()
  if (!run || run.includes('\n')) return undefined
  const tokens = run.split(/\s+/)
  if (tokens[0] !== 'bun' || tokens[1] !== 'install') return undefined
  let cwd: string | undefined
  const rest = tokens.slice(2)
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--frozen-lockfile') continue
    if (rest[i] === '--cwd' && cwd === undefined && rest[i + 1] !== undefined) {
      cwd = rest[++i]
      continue
    }
    return undefined
  }
  const wd = step['working-directory']
  if (cwd !== undefined) {
    if (wd !== undefined || (cwd !== '.kit' && cwd !== './.kit')) return undefined
    return '.kit'
  }
  if (wd === undefined) return '.'
  return wd === '.kit' || wd === './.kit' ? '.kit' : undefined
}

/**
 * Steps (by name, else their command) that repeat the install the kit setup action just ran: the
 * step right after it runs `bun install`, at the root or in `.kit`, which the action did already.
 */
export function redundantInstalls(doc: unknown, has: { root: boolean; kit: boolean }): string[] {
  if (!isRecord(doc) || setsWorkingDirectory(doc)) return []
  const out: string[] = []
  for (const job of Object.values(isRecord(doc.jobs) ? doc.jobs : {})) {
    if (!isRecord(job) || !Array.isArray(job.steps) || setsWorkingDirectory(job)) continue
    const steps = job.steps as unknown[]
    for (let i = 0; i + 1 < steps.length; i++) {
      const setup = steps[i]
      const next = steps[i + 1]
      if (!isRecord(setup) || !isRecord(next)) continue
      if (typeof setup.uses !== 'string' || !setup.uses.startsWith(SETUP_USES)) continue
      const w = setup.with
      if (w !== undefined && !isRecord(w)) continue
      if (w && Object.values(w).some((v) => typeof v === 'string' && v.trimStart().startsWith('$'))) continue
      const install = w?.install
      if (install !== undefined && install !== true && install !== 'true') continue
      const where = installedIn(next)
      if (where === undefined || !has[where === '.' ? 'root' : 'kit']) continue
      out.push(typeof next.name === 'string' && next.name.trim() ? next.name.trim() : String(next.run).trim())
    }
  }
  return out
}

/** One warning for every leftover found; undefined when there is none. */
export function checkLeftovers(findings: { detail: string; hint: string }[]): Check | undefined {
  if (!findings.length) return undefined
  return {
    id: 'leftovers',
    label: 'leftovers',
    status: 'warn',
    detail: findings.map((f) => f.detail).join('; '),
    hint: findings.map((f) => f.hint).join('. '),
  }
}
