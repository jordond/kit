import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { KitContext } from '../cli/command'
import type { KitConfig } from '../config/schema'
import { dotenvValue } from './dotenv'
import { ExitCode, KitError } from './errors'
import { detectPackageManager, hasBin, installRoot, pmExec } from './pm'
import { addChildEnv, type Env } from './proc'
import { type PipeResult, pipeSecret } from './secrets'
import { isWorker } from './worker'

/**
 * Cloudflare helpers (ported from brewd `lib/cloudflare-account.ts`, `lib/d1.ts`, `commands/db.ts`).
 *
 * Account pinning: wrangler reads the ambient CLOUDFLARE_ACCOUNT_ID for d1, r2 and secret, and only
 * falls back to wrangler.jsonc for deploy and dev. kit's `.env` loading does not override a variable
 * the shell already exports, so an id left over from another project would silently retarget those
 * commands at the wrong account (a d1 execute against someone else's database). The pin rides on
 * every spawn via `addChildEnv`: Bun.spawn snapshots the env kit started with, so mutating
 * `process.env` would reach no child.
 *
 * `cloudflare.accountId: 'from-env'` takes the id from CLOUDFLARE_ACCOUNT_ID instead, for a repo
 * that keeps it out of git. The same leftover-export risk applies, so a command marked `remote`
 * refuses when the shell and `.env` name different accounts, or neither names one.
 */

export const ACCOUNT_VARIABLE = 'CLOUDFLARE_ACCOUNT_ID'

export const WRANGLER_FILES = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'] as const

const ACCOUNT_ID = /^[0-9a-f]{32}$/
// TOML: matched within the root table only (before the first `[table]` header), so an
// `[env.staging]` account_id is never picked up.
const TOML_ACCOUNT_ID = /^\s*account_id\s*=\s*["']([0-9a-f]{32})["']/m

/** JSONC → JSON text: drops `//` and block comments outside strings, then trailing commas. */
export function stripJsonc(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const c = text[i]!
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      out += text.slice(i, j + 1)
      i = j + 1
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? text.length : end + 2
    } else {
      out += c
      i++
    }
  }
  // Trailing commas: strings are matched first so a `,]` inside one survives.
  return out.replace(
    /("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g,
    (_m, str: string | undefined, close: string) => str ?? close,
  )
}

function jsonAccountId(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(stripJsonc(text))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const id = (parsed as Record<string, unknown>).account_id
    return typeof id === 'string' && ACCOUNT_ID.test(id) ? id : undefined
  } catch {
    return undefined
  }
}

function tomlAccountId(text: string): string | undefined {
  const header = /^\s*\[/m.exec(text)
  const top = header ? text.slice(0, header.index) : text
  return TOML_ACCOUNT_ID.exec(top)?.[1]
}

/** Top-level `account_id` from the wrangler config in `dir`, or undefined when there is none. */
export function readAccountId(dir: string): { id?: string; file?: string } {
  for (const name of WRANGLER_FILES) {
    const file = join(dir, name)
    if (!existsSync(file)) continue
    const text = readFileSync(file, 'utf8')
    return { id: name.endsWith('.toml') ? tomlAccountId(text) : jsonAccountId(text), file }
  }
  return {}
}

/** The target whose wrangler config holds the account: any `cloudflare.d1` entry's, else the first worker. */
export function accountTarget(root: string, config: KitConfig): string | undefined {
  const d1 = Object.values(config.cloudflare?.d1 ?? {})[0]
  if (d1) return d1.target
  return Object.entries(config.targets).find(([, t]) => isWorker(root, t))?.[0]
}

/**
 * The value of `CLOUDFLARE_ACCOUNT_ID` in dotenv `text`, read as kit reads `.env`: the first line
 * that sets it. Undefined when no line does, or the value is blank.
 */
export function dotenvAccountId(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?CLOUDFLARE_ACCOUNT_ID\s*=\s*(.*?)\s*$/.exec(line)
    if (m) return dotenvValue(m[1] ?? '', 'env').trim() || undefined
  }
  return undefined
}

/** The account `'from-env'` names, or why it names none: nothing sets it, or the two sources disagree. */
export type EnvAccount =
  | { id: string; problem?: undefined }
  | { id?: undefined; problem: 'unset' | 'differs' }

/**
 * `CLOUDFLARE_ACCOUNT_ID` from `<root>/.env` and from `env`. kit fills the process env from `.env`
 * only where the shell left a key unset, so the two differ exactly when the shell exported another
 * id: then neither is trusted.
 */
export function envAccount(root: string, env: Env = process.env): EnvAccount {
  const file = join(root, '.env')
  const fromFile = existsSync(file) ? dotenvAccountId(readFileSync(file, 'utf8')) : undefined
  const fromShell = env[ACCOUNT_VARIABLE]?.trim() || undefined
  if (fromFile && fromShell && fromFile !== fromShell) return { problem: 'differs' }
  const id = fromFile ?? fromShell
  return id ? { id } : { problem: 'unset' }
}

/**
 * The `'from-env'` account for `command` (`kit deploy`), which reaches it; exit 3 when there is none.
 * The messages name the sources, never the ids.
 */
export function requireEnvAccount(root: string, command: string, env: Env = process.env): string {
  const account = envAccount(root, env)
  if (account.id) return account.id
  if (account.problem === 'differs') {
    throw new KitError(
      `${command} reaches the Cloudflare account, and ${ACCOUNT_VARIABLE} in the shell differs from the one in .env`,
      `Unset it in the shell (unset ${ACCOUNT_VARIABLE}), or make .env and the shell agree`,
      ExitCode.config,
    )
  }
  throw new KitError(
    `${command} reaches the Cloudflare account, and ${ACCOUNT_VARIABLE} is not set`,
    `Put the account id in .env as ${ACCOUNT_VARIABLE}=, or export it in the shell`,
    ExitCode.config,
  )
}

/**
 * `cloudflare.accountId` resolved: a literal id, read from wrangler config (`'from-wrangler'`), or
 * from CLOUDFLARE_ACCOUNT_ID (`'from-env'`). Undefined when unset, and for `'from-env'` when no
 * source names an id or they disagree: a local command runs unpinned, a remote one never gets here
 * (`guardRemote` refuses first).
 */
export function resolveAccountId(root: string, config: KitConfig): string | undefined {
  const configured = config.cloudflare?.accountId
  if (!configured) return undefined
  if (configured === 'from-env') return envAccount(root).id
  if (configured !== 'from-wrangler') return configured
  const name = accountTarget(root, config)
  const target = name ? config.targets[name] : undefined
  if (!name || !target) {
    throw new KitError(
      "cloudflare.accountId is 'from-wrangler' but there is no worker target to read it from",
      'Add a cloudflare.d1 entry or a worker target, or set the id literally',
      ExitCode.config,
    )
  }
  const dir = resolve(root, target.dir)
  const { id, file } = readAccountId(dir)
  if (!id) {
    const where = file ? relative(root, file) : `${target.dir}/wrangler.jsonc`
    throw new KitError(
      `No account_id in ${where}`,
      `Add "account_id" to ${where}, or set cloudflare.accountId in kit.config.ts`,
      ExitCode.config,
    )
  }
  return id
}

/** Resolve the account and pin it for every later child. Commands that run wrangler call this first. */
export function pinCloudflareAccount(root: string, config: KitConfig): string | undefined {
  const id = resolveAccountId(root, config)
  if (id) addChildEnv({ CLOUDFLARE_ACCOUNT_ID: id })
  return id
}

export interface WranglerCommand {
  cmd: string[]
  cwd: string
}

/** `wrangler …` from a target's dir, through its package manager (`bun x wrangler`). */
export function wrangler(
  root: string,
  config: KitConfig,
  target: string,
  ...args: string[]
): WranglerCommand {
  const t = config.targets[target]
  if (!t) {
    throw new KitError(
      `Unknown target "${target}"`,
      `Targets: ${Object.keys(config.targets).join(', ')}`,
      ExitCode.config,
    )
  }
  const cwd = resolve(root, t.dir)
  return { cmd: pmExec(detectPackageManager(cwd, root), 'wrangler', ...args), cwd }
}

/**
 * Install the dependencies of each worker target in `targets` that has no wrangler in its
 * node_modules (or an ancestor's up to the root), before kit runs `wrangler` there: without it the
 * package manager's exec falls through to whatever `wrangler` is on PATH (a Volta shim, a global
 * install) and fails with an error about that instead. One `<pm> install` per install root. Still no
 * wrangler after the install means the target does not depend on it: a precondition error naming
 * the fix.
 */
export async function ensureWrangler(
  ctx: Pick<KitContext, 'flags' | 'log'>,
  root: string,
  config: KitConfig,
  targets: string[],
): Promise<void> {
  const { run, runToStderr } = await import('./proc')
  const missing = [...new Set(targets)].filter((t) => {
    const target = config.targets[t]
    return target && !hasBin(root, target.dir, 'wrangler')
  })
  const done = new Set<string>()
  for (const t of missing) {
    const dir = resolve(root, config.targets[t]!.dir)
    const cwd = installRoot(dir, root)
    const where = relative(root, cwd) || '.'
    if (!done.has(cwd)) {
      done.add(cwd)
      const cmd = [detectPackageManager(dir, root), 'install']
      if (!ctx.flags.quiet) ctx.log.step(`${cmd.join(' ')} (${where}): ${t} has no wrangler installed`)
      const code = await (ctx.flags.json ? runToStderr : run)(cmd, { cwd })
      if (code !== 0) {
        throw new KitError(
          `${cmd.join(' ')} failed in ${where} (exit ${code})`,
          `kit runs wrangler from ${relative(root, dir) || '.'}; install its dependencies, then retry`,
          ExitCode.failed,
        )
      }
    }
    if (!hasBin(root, dir, 'wrangler')) {
      throw new KitError(
        `No wrangler installed for target "${t}" (${relative(root, dir) || '.'})`,
        `Add it as a dev dependency there: ${detectPackageManager(dir, root)} add -D wrangler`,
        ExitCode.precondition,
      )
    }
  }
}

/** `wrangler secret put <key>` with the value on stdin. */
export function wranglerSecretPut(w: WranglerCommand, value: string): Promise<PipeResult> {
  // wrangler reads the value from stdin when it isn't a TTY; it trims the trailing newline.
  return pipeSecret(w.cmd, `${value}\n`, { cwd: w.cwd })
}

/** Names from `wrangler secret list --format json` (`[{ name, type }]`); unparseable output → []. */
export function parseSecretNames(stdout: string): string[] {
  try {
    const parsed: unknown = JSON.parse(stdout)
    if (!Array.isArray(parsed)) return []
    const names: string[] = []
    for (const entry of parsed) {
      if (typeof entry === 'object' && entry !== null && 'name' in entry) {
        const { name } = entry as { name: unknown }
        if (typeof name === 'string' && name.length > 0) names.push(name)
      }
    }
    return names
  } catch {
    return []
  }
}

// —— D1 ————————————————————————————————————————————————————————————————————

export interface D1Database {
  /** Key in `cloudflare.d1`. */
  key: string
  /** Database name wrangler knows. */
  name: string
  target: string
  default?: boolean
  /** SQL file `kit db seed` runs, relative to the repo root. */
  seed?: string
}

/**
 * The database for `--db`: a `cloudflare.d1` key or database name. Without `--db` the only one, or
 * the one marked `default: true`; with several and no default, a usage error listing them.
 */
export function resolveD1(config: KitConfig, db: string | undefined): D1Database {
  const all = Object.entries(config.cloudflare?.d1 ?? {}).map(([key, d]) => ({ key, ...d }))
  if (!all.length) {
    throw new KitError(
      'No D1 databases configured',
      "Add cloudflare.d1 in kit.config.ts, e.g. { db: { name: 'my-db', target: 'api' } }",
      ExitCode.config,
    )
  }
  const names = all.map((d) => (d.key === d.name ? d.key : `${d.key} (${d.name})`)).join(', ')
  if (db === undefined || db === '') {
    if (all.length === 1) return all[0]!
    const fallback = all.find((d) => d.default)
    if (fallback) return fallback
    throw new KitError(`Several D1 databases; pick one with --db`, `Databases: ${names}`, ExitCode.usage)
  }
  const found = all.find((d) => d.key === db) ?? all.find((d) => d.name === db)
  if (!found) throw new KitError(`Unknown D1 database "${db}"`, `Databases: ${names}`, ExitCode.usage)
  return found
}

export const locality = (remote: boolean): string => (remote ? '--remote' : '--local')

export type D1Action =
  | { kind: 'migrate'; remote: boolean }
  | { kind: 'list'; remote: boolean }
  | { kind: 'create'; migration: string }
  | { kind: 'exec'; remote: boolean; sql?: string; file?: string; json?: boolean }
  | { kind: 'export'; remote: boolean; output: string }

/** `wrangler d1 …` args for an action. Wrangler finds `migrations_dir` from its d1_databases entry. */
export function d1Args(db: D1Database, action: D1Action): string[] {
  switch (action.kind) {
    case 'migrate':
      return ['d1', 'migrations', 'apply', db.name, locality(action.remote)]
    case 'list':
      return ['d1', 'migrations', 'list', db.name, locality(action.remote)]
    case 'create':
      return ['d1', 'migrations', 'create', db.name, action.migration]
    case 'exec': {
      const source = action.file ? ['--file', action.file] : ['--command', action.sql ?? '']
      return [
        'd1',
        'execute',
        db.name,
        locality(action.remote),
        ...source,
        ...(action.json ? ['--json'] : []),
      ]
    }
    case 'export':
      return ['d1', 'export', db.name, locality(action.remote), '--output', action.output]
  }
}

/** Flags every `kit db` command takes. */
export const dbArgs = {
  db: {
    type: 'string',
    description: 'cloudflare.d1 key or database name (default: the only one, or the default: true one)',
  },
} as const

export const remoteArg = {
  remote: { type: 'boolean', description: 'Deployed D1 (default: local)' },
} as const

/** `backups/<db>-<UTC timestamp>.sql` under the repo root: where `kit db backup` writes by default. */
export function backupFile(root: string, db: D1Database, now = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/\.\d+Z$/, 'Z')
    .replace(/[-:]/g, '')
  return join(root, 'backups', `${db.name}-${stamp}.sql`)
}

/** The database's `seed` file as an absolute path; exit 3 when none is configured or it is missing. */
export function seedFile(root: string, db: D1Database): string {
  if (!db.seed) {
    throw new KitError(
      `No seed file for ${db.name}`,
      `Set cloudflare.d1.${db.key}.seed in kit.config.ts, e.g. 'apps/${db.target}/seed.sql'`,
      ExitCode.config,
    )
  }
  const file = resolve(root, db.seed)
  if (!existsSync(file)) {
    throw new KitError(
      `Seed file ${db.seed} not found`,
      `cloudflare.d1.${db.key}.seed is relative to the repo root`,
      ExitCode.config,
    )
  }
  return file
}

/** How a `runD1` call ended. A dry run of a mutation runs nothing. */
export type D1Outcome = 'ok' | 'failed' | 'dry-run'

/**
 * Body of `kit db …`: resolve the database, pin the account, print the plan on --dry-run, confirm
 * remote mutations, run wrangler from the database's target dir with inherited stdio (wrangler's own
 * "apply N migrations?" prompt works). `--json` captures wrangler's output into one document, except
 * `exec`, where wrangler's `--json` result is the document.
 *
 * `confirm` defaults to `mutates`: a backup writes a local file (so --dry-run skips it) but changes
 * nothing remote. `'typed'` asks for the database's name (`confirmTyped`), which `--yes` never skips. `json` adds fields to the document kit writes (`file` for a backup).
 */
export async function runD1(
  ctx: Pick<KitContext, 'root' | 'config' | 'flags' | 'log'> & { args: { db?: string } },
  action: D1Action,
  opts: { mutates: boolean; confirm?: boolean | 'typed'; json?: Record<string, unknown> },
): Promise<D1Outcome> {
  const { requireProject } = await import('../cli/command')
  const { confirm, confirmTyped } = await import('./prompt')
  const { emitJson } = await import('./log')
  const { run, runQuiet, runToStderr } = await import('./proc')
  const { root, config } = requireProject(ctx)
  const db = resolveD1(config, ctx.args.db)
  const remote = 'remote' in action && action.remote
  const passJson = action.kind === 'exec' && ctx.flags.json
  const w = wrangler(root, config, db.target, ...d1Args(db, passJson ? { ...action, json: true } : action))
  const shown = `${relative(root, w.cwd) || '.'} $ ${w.cmd.join(' ')}`

  if (ctx.flags.dryRun && opts.mutates) {
    if (ctx.flags.json)
      emitJson({ dryRun: true, db: db.name, remote, ...opts.json, cmd: w.cmd, cwd: relative(root, w.cwd) })
    else ctx.log.step(shown)
    return 'dry-run'
  }
  await ensureWrangler(ctx, root, config, [db.target])
  pinCloudflareAccount(root, config)
  const ask = opts.confirm ?? opts.mutates
  if (ask === 'typed' && remote) {
    await confirmTyped({
      target: [`Remote ${db.name}, the deployed database, is written by:`, `  ${shown}`],
      word: db.name,
      interactive: ctx.flags.interactive,
    })
  } else if (ask && remote && !(await confirm(ctx.flags, `Run against remote ${db.name}?`))) {
    throw new KitError('Cancelled', undefined, ExitCode.interrupted)
  }
  if (!ctx.flags.json) ctx.log.dim(shown)
  if (ctx.flags.json && !passJson) {
    const { code, output } = await runQuiet(w.cmd, { cwd: w.cwd })
    emitJson({ db: db.name, remote, ...opts.json, ok: code === 0, output })
    if (code !== 0) process.exitCode = ExitCode.failed
    return code === 0 ? 'ok' : 'failed'
  }
  // An export's result is the file; wrangler's progress must not land on stdout beside its path.
  const code = await (action.kind === 'export' ? runToStderr : run)(w.cmd, { cwd: w.cwd })
  if (code !== 0) process.exitCode = ExitCode.failed
  return code === 0 ? 'ok' : 'failed'
}

/** SQLite string literal (doubles embedded `'`). Values go to wrangler as one argv element, never a shell. */
export function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** Every table of a database, for the "is it empty" check before a remote restore. */
export const TABLES_SQL = "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"

/**
 * User tables from `d1 execute --json` output for `TABLES_SQL` (`[{ results: [{ name }] }]`), leaving
 * out SQLite's and Cloudflare's own (`sqlite_*`, `_cf_*`). Undefined when the output is not that shape.
 */
export function d1Tables(stdout: string): string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout)
    const first: unknown = Array.isArray(parsed) ? parsed[0] : parsed
    if (!first || typeof first !== 'object' || !('results' in first)) return undefined
    const { results } = first as { results: unknown }
    if (!Array.isArray(results)) return undefined
    const names: string[] = []
    for (const row of results) {
      const name: unknown = row && typeof row === 'object' ? (row as { name?: unknown }).name : undefined
      if (typeof name !== 'string') return undefined
      if (!name.startsWith('sqlite_') && !name.startsWith('_cf_')) names.push(name)
    }
    return names
  } catch {
    return undefined
  }
}
