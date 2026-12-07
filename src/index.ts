import { type KitContext, requireProject } from './cli/command'
import type { KitConfigInput } from './config/schema'
import { pinCloudflareAccount as pin } from './lib/cloudflare'
import type { KvOptions } from './lib/cloudflare-data'
import type { WorkerCheck } from './lib/env/workers-check'

export type { BuiltinOptions, Flags, Group, KitCommand, KitContext, RemoteCheck } from './cli/command'
export { defineCommand, requireProject } from './cli/command'
export type { KitConfig, KitConfigInput } from './config/schema'
export { onCleanup } from './lib/cleanup'
export { ExitCode, KitError } from './lib/errors'
export { confirmTyped, type TypedConfirmation, type TypedPrompt } from './lib/prompt'
export { requireTools, type Tool } from './lib/tools'
export {
  addChildEnv,
  childEnv,
  kitArgv,
  ProcError,
  run,
  runCapture,
  runInteractive,
  runLines,
  runOrThrow,
  runQuiet,
} from './lib/proc'
export {
  definePreflight,
  type Preflight,
  type PreflightContext,
  type PreflightInfo,
} from './lib/release/preflight'
export { commandStep, runSteps, type Step, type StepGroup, type StepResult } from './lib/steps'

export type { WorkerCheck } from './lib/env/workers-check'
export { readWranglerConfig } from './lib/worker'
export type { KvOptions }

/**
 * Pin the Cloudflare account (`cloudflare.accountId`) for every child kit starts afterwards and
 * return its id; undefined when none is configured (or `'from-env'` names none). A command marked
 * `remote` is pinned already; call this from a command that is not, before it runs wrangler or
 * `childEnv()` spawns. Exits 3 for `'from-wrangler'` without an `account_id`.
 */
export function pinCloudflareAccount(ctx: Pick<KitContext, 'root' | 'config'>): string | undefined {
  const { root, config } = requireProject(ctx)
  return pin(root, config)
}

type StoreCtx = Pick<KitContext, 'root' | 'config' | 'flags' | 'log'>

/**
 * Rows of `sql` on a `cloudflare.d1` database (`db`, or the only or default one), the local one
 * unless `remote`; `statement` picks which statement's rows (default the first). Runs wrangler from
 * the database's target with the account pinned. Never prompts and ignores `--dry-run`: confirm a
 * write with `confirmTyped` first. Failure throws a KitError.
 */
export async function d1Query<T = Record<string, unknown>>(
  ctx: StoreCtx,
  sql: string,
  opts: { db?: string; remote?: boolean; statement?: number } = {},
): Promise<T[]> {
  return (await import('./lib/cloudflare-data')).d1Query<T>(ctx, sql, opts)
}

/** The value of a KV key on a worker target's binding, or undefined when it is not there. Never prompts. */
export async function kvGet(
  ctx: StoreCtx,
  key: string,
  opts: KvOptions,
): Promise<{ value: string; metadata?: unknown } | undefined> {
  return (await import('./lib/cloudflare-data')).kvGet(ctx, key, opts)
}

/** Write a KV key (the value is one argv element; never prompts, ignores `--dry-run`). */
export async function kvPut(
  ctx: StoreCtx,
  key: string,
  value: string,
  opts: KvOptions & { metadata?: unknown },
): Promise<void> {
  return (await import('./lib/cloudflare-data')).kvPut(ctx, key, value, opts)
}

/**
 * What `kit env check --workers` finds, for a repo command: each target's `env.workerSecrets`
 * compared by name with `wrangler secret list` on its deployed Worker (`env` for a wrangler
 * environment), the account pinned as kit pins it. All targets in `env.workerSecrets` when `targets`
 * is empty; an unknown one throws. Missing optional names are in `optionalMissing` and leave the
 * status `ok`.
 */
export async function checkWorkerSecrets(
  ctx: KitContext,
  targets: string[] = [],
  opts: { env?: string } = {},
): Promise<Record<string, WorkerCheck>> {
  const { requireProject } = await import('./cli/command')
  const lib = await import('./lib/env/workers-check')
  const { root, config } = requireProject(ctx)
  return lib.checkWorkerSecrets(ctx, root, config, lib.workerCheckTargets(config, targets), opts.env)
}

/** Typed identity helper for `kit.config.ts`. Validation happens when kit loads the file. */
export function defineConfig(config: KitConfigInput): KitConfigInput {
  return config
}
