import type { KitContext } from '../cli/command'
import { requireProject } from '../cli/command'
import { d1Args, ensureWrangler, locality, pinCloudflareAccount, resolveD1, wrangler } from './cloudflare'
import { ExitCode, KitError } from './errors'
import { runPiped } from './proc'
import { redact } from './secrets'

/**
 * Reading and writing a Worker's D1 and KV data from a repo command: wrangler, run from the
 * target's directory with the account pinned. Nothing here prompts or honours `--dry-run`: the
 * caller confirms a write (`confirmTyped`) before it calls one.
 */

/** What these helpers read from a command's context. */
export type StoreCtx = Pick<KitContext, 'root' | 'config' | 'flags' | 'log'>

/** The last three lines of wrangler's stderr (stdout when stderr is empty), redacted. */
const tail = (stderr: string, stdout: string): string =>
  redact((stderr.trim() || stdout.trim()).split('\n').slice(-3).join('\n'))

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
 * Run `sql` on a `cloudflare.d1` database (`--db`, or the only/default one; the local database
 * unless `remote`) and return the rows of statement `statement` (default the first).
 */
export async function d1Query<T = Record<string, unknown>>(
  ctx: StoreCtx,
  sql: string,
  opts: { db?: string; remote?: boolean; statement?: number } = {},
): Promise<T[]> {
  const { root, config } = requireProject(ctx)
  const db = resolveD1(config, opts.db)
  await ensureWrangler(ctx, root, config, [db.target])
  pinCloudflareAccount(root, config)
  const args = d1Args(db, { kind: 'exec', remote: opts.remote ?? false, sql, json: true })
  const w = wrangler(root, config, db.target, ...args)
  const r = await runPiped(w.cmd, { cwd: w.cwd })
  const statements = r.code === 0 ? parseD1Results(r.stdout) : undefined
  if (!statements) {
    throw new KitError(
      `wrangler d1 execute on ${db.name} failed${r.code === 0 ? ': its output was not JSON' : ` (exit ${r.code})`}`,
      tail(r.stderr, r.stdout) || undefined,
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
  pinCloudflareAccount(root, config)
  const args = [what, ...head, '--binding', opts.binding, ...more, locality(opts.remote ?? false)]
  const w = wrangler(root, config, opts.target, 'kv', 'key', ...args)
  const r = await runPiped(w.cmd, { cwd: w.cwd })
  if (r.code !== 0) {
    throw new KitError(
      `wrangler kv key ${what} on ${opts.binding} failed (exit ${r.code})`,
      tail(r.stderr, r.stdout) || undefined,
      ExitCode.failed,
    )
  }
  return r
}

/**
 * The value of `key` (exactly what wrangler prints) and its metadata when it has any, or undefined
 * when the key is not there.
 * Wrangler prints `Value not found` and exits 0 for a missing key, so a `kv key list --prefix`
 * existence check runs first.
 */
export async function kvGet(
  ctx: StoreCtx,
  key: string,
  opts: KvOptions,
): Promise<{ value: string; metadata?: unknown } | undefined> {
  const listed = await kv(ctx, opts, 'list', [], ['--prefix', key])
  const entries = parseArray(listed.stdout)
  if (!entries) {
    throw new KitError(`wrangler kv key list on ${opts.binding} printed no JSON`, undefined, ExitCode.failed)
  }
  const entry = entries.find((e) => (e as { name?: unknown } | null)?.name === key) as
    | { metadata?: unknown }
    | undefined
  if (!entry) return undefined
  const got = await kv(ctx, opts, 'get', [key])
  return { value: got.stdout, ...(entry.metadata === undefined ? {} : { metadata: entry.metadata }) }
}

/** Write `value` at `key` (one argv element: use `wrangler kv key put --path` for a large value). */
export async function kvPut(
  ctx: StoreCtx,
  key: string,
  value: string,
  opts: KvOptions & { metadata?: unknown },
): Promise<void> {
  await kv(
    ctx,
    opts,
    'put',
    [key, value],
    opts.metadata === undefined ? [] : ['--metadata', JSON.stringify(opts.metadata)],
  )
}
