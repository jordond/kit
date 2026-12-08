import { existsSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import type { KitContext } from '../cli/command'
import { requireProject } from '../cli/command'
import type { KitConfig } from '../config/schema'
import {
  ACCOUNT_VARIABLE,
  d1Args,
  ensureWrangler,
  locality,
  pinCloudflareAccount,
  requireEnvAccount,
  resolveD1,
  wrangler,
} from './cloudflare'
import { ExitCode, KitError } from './errors'
import { addChildEnv, runLines, runPiped } from './proc'
import { redact, registerSecret, secretFile } from './secrets'

/**
 * Reading and writing a Worker's D1 and KV data from a repo command: wrangler, run from the
 * target's directory with the account pinned. Nothing here prompts: the caller confirms a write
 * (`confirmTyped`) before it calls one. Under `--dry-run` a KV write, and a D1 statement the
 * caller marks `write`, log what they would do and run nothing.
 */

/** What these helpers read from a command's context. */
export type StoreCtx = Pick<KitContext, 'root' | 'config' | 'flags' | 'log'>

/** A JSON object in `text`: the whole text, or from the first `{` to the last `}` after a banner. */
function parseObject(text: string): Record<string, unknown> | undefined {
  const from = text.indexOf('{')
  const to = text.lastIndexOf('}')
  if (from < 0 || to < from) return undefined
  try {
    const parsed: unknown = JSON.parse(text.slice(from, to + 1))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/** The lines of wrangler's error output worth showing: its `[ERROR]` blocks, else the last three lines. */
function tailLines(text: string): string {
  // Wrangler colours `[ERROR]` piece by piece, so the codes go before anything is matched.
  const lines = Bun.stripANSI(text)
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => !l.includes('Logs were written to'))
  const picked: string[] = []
  let inError = false
  for (const l of lines) {
    if (!l.trim()) inError = false
    else {
      if (l.includes('[ERROR]')) inError = true
      if (inError) picked.push(l)
    }
  }
  const kept = lines.filter((l) => l.trim())
  return (picked.length ? picked : kept.slice(-3)).join('\n')
}

/**
 * Why wrangler failed, redacted: the `error.text` (or `message`) of the JSON error it prints under
 * `--json`, else the `[ERROR]` lines wrangler prints (and their continuation lines), else the last
 * three lines of stderr (stdout when stderr is empty), without blank lines or the "Logs were written"
 * line wrangler ends with. `hide` are strings (SQL) wrangler may echo that the redaction registry
 * does not hold.
 */
function failure(stderr: string, stdout: string, hide: string[] = []): string {
  let message: string | undefined
  for (const text of [stderr, stdout]) {
    const error = parseObject(text)?.error as { text?: unknown; message?: unknown } | undefined
    const found = error?.text ?? error?.message
    if (typeof found === 'string' && found) {
      message = found
      break
    }
  }
  let out = redact(message ?? tailLines(stderr.trim() || stdout.trim()))
  for (const h of hide) if (h) out = out.split(h).join('***')
  return out
}

/** A JSON array in `stdout`: the whole text, or the slice from the first `[` when wrangler printed a banner first. */
function parseArray(stdout: string): unknown[] | undefined {
  for (const text of [stdout, stdout.slice(Math.max(stdout.indexOf('['), 0))]) {
    try {
      const parsed: unknown = JSON.parse(text)
      if (Array.isArray(parsed)) return parsed
    } catch {}
  }
  return undefined
}

/** `wrangler d1 execute --json` output: one `{ results }` per statement. Undefined when it is not that. */
export function parseD1Results(stdout: string): { results: unknown[] }[] | undefined {
  const parsed = parseArray(stdout)
  if (
    !parsed?.every(
      (s) => typeof s === 'object' && s !== null && Array.isArray((s as { results?: unknown }).results),
    )
  )
    return undefined
  return parsed as { results: unknown[] }[]
}

/**
 * Pin the account for a call. A deployed store (`remote`) takes the strict path a `remote` command
 * does: with `'from-env'`, exit 3 unless CLOUDFLARE_ACCOUNT_ID names one account, so the shell's
 * ambient account never reaches wrangler. A local call pins leniently.
 */
function pin(root: string, config: KitConfig, remote: boolean, what: string): void {
  if (remote && config.cloudflare?.accountId === 'from-env') {
    addChildEnv({ [ACCOUNT_VARIABLE]: requireEnvAccount(root, what) })
    return
  }
  pinCloudflareAccount(root, config)
}

export interface D1QueryOptions {
  /** A `cloudflare.d1` key or database name; the only or default one when absent. */
  db?: string
  /** The deployed database; the local one otherwise. */
  remote?: boolean
  /** Which statement's rows to return (default the first). */
  statement?: number
  /** A wrangler environment (`--env`). */
  env?: string
  /** The SQL changes data: under `--dry-run` log it and run nothing. */
  write?: boolean
}

/**
 * Run `sql` on a `cloudflare.d1` database and return the rows of statement `statement`. Under
 * `--dry-run` a `write: true` call logs the database (the SQL only with `--verbose`) and returns `[]`.
 */
export async function d1Query<T = Record<string, unknown>>(
  ctx: StoreCtx,
  sql: string,
  opts: D1QueryOptions = {},
): Promise<T[]> {
  const { root, config } = requireProject(ctx)
  const db = resolveD1(config, opts.db)
  const remote = opts.remote ?? false
  if (opts.write && ctx.flags.dryRun) {
    ctx.log.step(`dry run: would run a write statement on ${db.name} (${remote ? 'remote' : 'local'})`)
    if (ctx.flags.verbose) ctx.log.dim(sql)
    return []
  }
  await ensureWrangler(ctx, root, config, [db.target])
  pin(root, config, remote, 'd1Query')
  // `--command=<sql>` as one token: SQL that starts with `-` (a `-- note` comment) is never a flag.
  const args = d1Args(db, { kind: 'exec', remote, sql, json: true }).flatMap((a, i, all) =>
    all[i - 1] === '--command' ? [] : a === '--command' ? [`--command=${sql}`] : [a],
  )
  const w = wrangler(root, config, db.target, ...args, ...(opts.env ? [`--env=${opts.env}`] : []))
  const r = await runPiped(w.cmd, { cwd: w.cwd })
  const statements = r.code === 0 ? parseD1Results(r.stdout) : undefined
  if (!statements) {
    throw new KitError(
      `wrangler d1 execute on ${db.name} failed${r.code === 0 ? ': its output was not JSON' : ` (exit ${r.code})`}`,
      failure(r.stderr, r.stdout, [sql]) || undefined,
      ExitCode.failed,
    )
  }
  const which = opts.statement ?? 0
  const found = statements[which]
  if (!found) {
    throw new KitError(
      `No statement ${which} in the result of wrangler d1 execute on ${db.name}`,
      `It returned ${statements.length} statement result(s)`,
      ExitCode.failed,
    )
  }
  return found.results as T[]
}

export interface KvOptions {
  /** The worker target whose directory (and wrangler config) holds the binding. */
  target: string
  /** The KV namespace binding in that target's wrangler config. */
  binding: string
  /** The deployed namespace; the local one otherwise. */
  remote?: boolean
  /** A wrangler environment (`--env`), for a binding declared only under `env.<name>`. */
  env?: string
}

/** A key that starts with `-` would reach wrangler as a flag. */
function requireKey(key: string): void {
  if (key === '' || key.startsWith('-')) {
    throw new KitError(
      `${JSON.stringify(key)} is not a usable KV key`,
      'wrangler would read a key that is empty or starts with "-" as a flag',
      ExitCode.usage,
    )
  }
}

async function kv(
  ctx: StoreCtx,
  opts: KvOptions,
  what: string,
  head: string[],
  more: string[] = [],
): Promise<{ stdout: string }> {
  const { root, config } = requireProject(ctx)
  await ensureWrangler(ctx, root, config, [opts.target])
  pin(root, config, opts.remote ?? false, `kv${what[0]!.toUpperCase()}${what.slice(1)}`)
  const args = [
    what,
    ...head,
    '--binding',
    opts.binding,
    ...(opts.env ? [`--env=${opts.env}`] : []),
    ...more,
    locality(opts.remote ?? false),
  ]
  const w = wrangler(root, config, opts.target, 'kv', 'key', ...args)
  const r = await runPiped(w.cmd, { cwd: w.cwd })
  if (r.code !== 0) {
    throw new KitError(
      `wrangler kv key ${what} on ${opts.binding} failed (exit ${r.code})`,
      failure(r.stderr, r.stdout) || undefined,
      ExitCode.failed,
    )
  }
  return r
}

/**
 * The value of `key` (exactly what wrangler prints) and its metadata when it has any, or undefined
 * when the key is not there. A local `kv key get` prints `Value not found` and exits 0, and a remote
 * one fails with a 404 that a missing namespace shares, so a `kv key list --prefix` existence check
 * runs first (it lists every key that starts with `key`: keep keys specific).
 */
export async function kvGet(
  ctx: StoreCtx,
  key: string,
  opts: KvOptions,
): Promise<{ value: string; metadata?: unknown } | undefined> {
  requireKey(key)
  const entry = (await kvList(ctx, { ...opts, prefix: key })).find((e) => e.name === key)
  if (!entry) return undefined
  const got = await kv(ctx, opts, 'get', [key])
  return { value: got.stdout, ...(entry.metadata === undefined ? {} : { metadata: entry.metadata }) }
}

/** One key of a `kvList`. */
export interface KvKey {
  name: string
  /** Unix seconds, when the key expires. */
  expiration?: number
  metadata?: unknown
}

/**
 * Every key of the namespace, or of those that start with `prefix`. Wrangler follows the list's
 * cursor to the end (local and remote alike) and prints the whole of it: there is no limit and no
 * page to ask for, so a large namespace is slow and held in memory. Pass a `prefix` to bound it.
 */
export async function kvList(ctx: StoreCtx, opts: KvOptions & { prefix?: string }): Promise<KvKey[]> {
  const listed = await kv(ctx, opts, 'list', [], opts.prefix ? [`--prefix=${opts.prefix}`] : [])
  const entries = parseArray(listed.stdout)
  if (!entries) {
    throw new KitError(`wrangler kv key list on ${opts.binding} printed no JSON`, undefined, ExitCode.failed)
  }
  return entries.filter((e): e is KvKey => typeof (e as { name?: unknown } | null)?.name === 'string')
}

/**
 * Delete `key`. Wrangler asks nothing, and a key that is not there is not an error (local prints the
 * same lines and exits 0; the deployed API's delete is idempotent), so this resolves either way: a
 * caller that must tell the two apart checks `kvGet` first. Under `--dry-run` it logs the key and
 * the target and deletes nothing.
 */
export async function kvDelete(ctx: StoreCtx, key: string, opts: KvOptions): Promise<void> {
  requireKey(key)
  if (ctx.flags.dryRun) {
    ctx.log.step(
      `dry run: would delete KV key ${JSON.stringify(key)} on ${opts.target}/${opts.binding} (${opts.remote ? 'remote' : 'local'})`,
    )
    return
  }
  await kv(ctx, opts, 'delete', [key])
}

/**
 * Run the SQL in `file` (a path from the repo root, or absolute) on a `cloudflare.d1` database. It
 * is always a write: under `--dry-run` it logs the database and the file and runs nothing. A missing
 * file exits 2. A deployed run passes `--yes`, so wrangler never stops to ask "Ok to proceed?".
 * The caller confirms a remote run first (`confirmTyped`). Wrangler's output streams live to stderr
 * (never stdout, so `--json` stays one document), redacted, one line at a time; `onLine` gets each
 * of those lines too, so a caller can watch for a marker. A failure reports wrangler's `[ERROR]` lines.
 */
export async function d1Execute(
  ctx: StoreCtx,
  file: string,
  opts: { db?: string; remote?: boolean; env?: string; onLine?: (line: string) => void } = {},
): Promise<void> {
  const { root, config } = requireProject(ctx)
  const db = resolveD1(config, opts.db)
  const remote = opts.remote ?? false
  const path = resolve(root, file)
  if (!existsSync(path)) {
    throw new KitError(`SQL file not found: ${relative(root, path) || path}`, undefined, ExitCode.usage)
  }
  if (ctx.flags.dryRun) {
    ctx.log.step(
      `dry run: would run ${relative(root, path) || path} on ${db.name} (${remote ? 'remote' : 'local'})`,
    )
    return
  }
  await ensureWrangler(ctx, root, config, [db.target])
  pin(root, config, remote, 'd1Execute')
  const w = wrangler(
    root,
    config,
    db.target,
    ...d1Args(db, { kind: 'exec', remote, file: path }),
    ...(remote ? ['--yes'] : []),
    ...(opts.env ? [`--env=${opts.env}`] : []),
  )
  const r = await runLines(w.cmd, {
    cwd: w.cwd,
    onLine: (raw) => {
      const line = redact(raw)
      ctx.log.info(line)
      opts.onLine?.(line)
    },
  })
  if (r.code !== 0) {
    throw new KitError(
      `wrangler d1 execute on ${db.name} failed (exit ${r.code})`,
      failure(r.output, '') || undefined,
      ExitCode.failed,
    )
  }
}

/**
 * Write `value` at `key`. The value is registered for redaction first, so wrangler echoing it in an
 * error is masked. A value that starts with `-` travels through a 0600 file (`--path`) so it is
 * never read as a flag. Under `--dry-run` it logs the key and the target, never the value.
 */
export async function kvPut(
  ctx: StoreCtx,
  key: string,
  value: string,
  opts: KvOptions & { metadata?: unknown },
): Promise<void> {
  requireKey(key)
  if (ctx.flags.dryRun) {
    ctx.log.step(
      `dry run: would write KV key ${JSON.stringify(key)} on ${opts.target}/${opts.binding} (${opts.remote ? 'remote' : 'local'})`,
    )
    return
  }
  registerSecret(value)
  const viaFile = value.startsWith('-')
  await kv(ctx, opts, 'put', viaFile ? [key] : [key, value], [
    ...(viaFile ? [`--path=${secretFile('kv-put-value', value)}`] : []),
    ...(opts.metadata === undefined ? [] : [`--metadata=${JSON.stringify(opts.metadata)}`]),
  ])
}
