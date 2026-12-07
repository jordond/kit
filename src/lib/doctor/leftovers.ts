import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { installDir, KIT_DIR } from '../../config/load'
import type { KitConfig } from '../../config/schema'
import { plainExpressions } from '../env/github'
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
    .every((l) => /^source\s+["'][^"']+["']\s*(#.*)?$/.test(l))
}

/** The only top-level keys of a placeholder package.json: anything else is configuration. */
const STUB_KEYS = new Set([
  'name',
  'version',
  'private',
  'description',
  'license',
  'packageManager',
  'type',
  'scripts',
])

const ECHO_ONLY =
  /^(?:echo(?:[ \t]+(?:'[^']*'|"[^"$`]*"|[\w.,:/-]+))*|true|:|exit 0)(?:[ \t]*&&[ \t]*(?:exit 0|true))?$/

/** A package.json that holds nothing but scripts that only echo: a placeholder, not a package. */
export function stubPackage(pkg: unknown): boolean {
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return false
  const p = pkg as Record<string, unknown>
  if (Object.keys(p).some((k) => !STUB_KEYS.has(k))) return false
  const scripts = p.scripts
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return false
  const values = Object.values(scripts as Record<string, unknown>)
  return (
    values.length > 0 &&
    values.every((v) => typeof v === 'string' && !/[\r\n]/.test(v) && ECHO_ONLY.test(v.trim()))
  )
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
 * A condition on either step means the install is not always repeated, so it is left alone.
 * `original` is the same workflow parsed without `plainExpressions`, for the step names.
 */
export function redundantInstalls(
  doc: unknown,
  has: { root: boolean; kit: boolean },
  original?: unknown,
): string[] {
  if (!isRecord(doc) || setsWorkingDirectory(doc)) return []
  const out: string[] = []
  const originalJobs = isRecord(original) && isRecord(original.jobs) ? original.jobs : {}
  for (const [key, job] of Object.entries(isRecord(doc.jobs) ? doc.jobs : {})) {
    if (!isRecord(job) || !Array.isArray(job.steps) || setsWorkingDirectory(job)) continue
    const steps = job.steps as unknown[]
    const oj = originalJobs[key]
    const originalSteps = isRecord(oj) && Array.isArray(oj.steps) ? (oj.steps as unknown[]) : []
    for (let i = 0; i + 1 < steps.length; i++) {
      const setup = steps[i]
      const next = steps[i + 1]
      if (!isRecord(setup) || !isRecord(next)) continue
      if (typeof setup.uses !== 'string' || !setup.uses.startsWith(SETUP_USES)) continue
      if (setup.if !== undefined || setup['continue-on-error'] !== undefined || next.if !== undefined)
        continue
      const w = setup.with
      if (w !== undefined && !isRecord(w)) continue
      if (w && Object.values(w).some((v) => typeof v === 'string' && v.trimStart().startsWith('$'))) continue
      const install = w?.install
      if (install !== undefined && install !== true && install !== 'true') continue
      const where = installedIn(next)
      if (where === undefined || !has[where === '.' ? 'root' : 'kit']) continue
      const run = String(next.run).trim()
      const o = originalSteps[i + 1]
      const name = isRecord(o) && typeof o.name === 'string' ? o.name : next.name
      const shown = typeof name === 'string' ? name.trim() : ''
      // A name that held an expression reads mangled in the rewritten text: show the position instead.
      if (!shown) out.push(run)
      else out.push(name === next.name && shown.includes('$') ? `step ${i + 2}: ${run}` : shown)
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

/** The leftovers check for a repo: each rule is probed on its own, and a file that cannot be read adds nothing. */
export function findLeftovers(root: string, config: KitConfig | undefined): Check | undefined {
  const findings: { detail: string; hint: string }[] = []
  const read = (p: string) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : undefined)
  const rel = (d: string) => (d === '.' || d === '' ? '' : `${d.replace(/\/+$/, '')}/`)
  const probe = (fn: () => void) => {
    try {
      fn()
    } catch {
      // A directory where a file belongs, or a file that does not parse, is no finding.
    }
  }

  if (config?.release?.ios || config?.release?.android) {
    const dirs = new Set(
      ['.', config.release.fastlaneDir, config.gradle?.root, config.toolchain?.root].filter(
        (d): d is string => d !== undefined,
      ),
    )
    for (const d of dirs) {
      probe(() => {
        const gemfile = `${rel(d)}Gemfile`
        const text = read(gemfile)
        if (text === undefined || !emptyGemfile(text)) return
        const lock = existsSync(join(root, `${gemfile}.lock`)) ? ' and Gemfile.lock' : ''
        findings.push({
          detail: `${gemfile} declares no gems`,
          hint: `Delete ${gemfile}${lock}: kit runs fastlane from its own bundle`,
        })
      })
    }
  }

  const installed = installDir(root)
  const seen = new Set<string>()
  for (const t of Object.values(config?.targets ?? {})) {
    if ((t.kind !== 'gradle' && t.kind !== 'kotlin') || t.dir === '.' || t.dir === installed) continue
    const file = `${rel(t.dir)}package.json`
    if (seen.has(file)) continue
    seen.add(file)
    probe(() => {
      const text = read(file)
      if (text === undefined) return
      const pkg: unknown = JSON.parse(text)
      if (!stubPackage(pkg)) return
      const name = (pkg as { name?: unknown }).name
      findings.push({
        detail: `${file} is a stub (its scripts only echo)`,
        hint: `kit runs a ${t.kind} target without package scripts. Delete it if no workspace depends on \`${typeof name === 'string' ? name : t.dir}\`, then run the install to update the lockfile`,
      })
    })
  }

  const has = {
    root: existsSync(join(root, 'package.json')),
    kit: existsSync(join(root, KIT_DIR, 'package.json')),
  }
  const wfDir = join(root, '.github/workflows')
  let files: string[] = []
  probe(() => {
    files = existsSync(wfDir) ? readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f)) : []
  })
  for (const file of files) {
    probe(() => {
      const text = readFileSync(join(wfDir, file), 'utf8')
      const doc: unknown = Bun.YAML.parse(plainExpressions(text))
      let original: unknown
      try {
        original = Bun.YAML.parse(text)
      } catch {
        // Names fall back to the step's position.
      }
      for (const step of redundantInstalls(doc, has, original)) {
        findings.push({
          detail: `.github/workflows/${file}: "${step}" repeats the setup action's install`,
          hint: "Delete the step: jordond/kit/.github/actions/setup has already installed there (install defaults to 'true')",
        })
      }
    })
  }
  return checkLeftovers(findings)
}
