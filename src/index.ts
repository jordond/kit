import { resolve } from 'node:path'
import { type KitContext, requireProject } from './cli/command'
import type { KitConfigInput } from './config/schema'
import { pinCloudflareAccount as pin } from './lib/cloudflare'
import type { D1QueryOptions, KvOptions, StoreCtx } from './lib/cloudflare-data'
import type { DeviceTarget } from './lib/devices'
import type { ScreenRecording } from './lib/devices/record'
import type { WorkerCheck } from './lib/env/workers-check'
import type { AppFileChanges } from './lib/fixtures/files'
import { emitJson as logEmitJson, jsonEmitted, log } from './lib/log'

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
export type { DeviceTarget, KvOptions }

/**
 * Write the one JSON document of a `--json` run to stdout. A run has exactly one: call this once.
 * To fail, call it, then throw a `KitError` (or set `process.exitCode`): kit sees the document is
 * written and adds none of its own `{ ok: false, ... }`. A second call in the same run writes
 * nothing and warns on stderr.
 */
export function emitJson(value: unknown): void {
  if (jsonEmitted()) {
    log.warn('emitJson called twice in one run: the second document was not written')
    return
  }
  logEmitJson(value)
}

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

/**
 * Rows of `sql` on a `cloudflare.d1` database (`db`, or the only or default one), the local one
 * unless `remote`; `statement` picks which statement's rows (default the first). Runs wrangler from
 * the database's target with the account pinned (`remote: true` takes the strict pin: with
 * `'from-env'`, exit 3 unless the env names one account). `env` is a wrangler environment. Never
 * prompts: confirm a write with `confirmTyped` first, and pass `write: true` on a statement that
 * changes data so `--dry-run` logs it and returns `[]` instead of running it. Failure throws a KitError.
 */
export async function d1Query<T = Record<string, unknown>>(
  ctx: StoreCtx,
  sql: string,
  opts: D1QueryOptions = {},
): Promise<T[]> {
  return (await import('./lib/cloudflare-data')).d1Query<T>(ctx, sql, opts)
}

/** Every key of a KV namespace (or those under `prefix`), with expiration and metadata. Never prompts. */
export async function kvList(
  ctx: StoreCtx,
  opts: KvOptions & { prefix?: string },
): Promise<{ name: string; expiration?: number; metadata?: unknown }[]> {
  return (await import('./lib/cloudflare-data')).kvList(ctx, opts)
}

/**
 * Delete a KV key; a key that is not there is not an error. Never prompts; under `--dry-run` it logs
 * the key and the target and deletes nothing.
 */
export async function kvDelete(ctx: StoreCtx, key: string, opts: KvOptions): Promise<void> {
  return (await import('./lib/cloudflare-data')).kvDelete(ctx, key, opts)
}

/**
 * Run a SQL file (from the repo root) on a `cloudflare.d1` database. Always a write: confirm a
 * remote run first; under `--dry-run` it logs the database and file and runs nothing. A missing file exits 2.
 * Wrangler's output streams live to stderr (stdout stays free for `--json`); `onLine` is called with
 * each output line (redacted), for a caller that watches for a marker. A failure reports wrangler's
 * `[ERROR]` lines.
 */
export async function d1Execute(
  ctx: StoreCtx,
  file: string,
  opts: { db?: string; remote?: boolean; env?: string; onLine?: (line: string) => void } = {},
): Promise<void> {
  return (await import('./lib/cloudflare-data')).d1Execute(ctx, file, opts)
}

/** The value of a KV key on a worker target's binding, or undefined when it is not there. Never prompts. */
export async function kvGet(
  ctx: StoreCtx,
  key: string,
  opts: KvOptions,
): Promise<{ value: string; metadata?: unknown } | undefined> {
  return (await import('./lib/cloudflare-data')).kvGet(ctx, key, opts)
}

/**
 * Write a KV key (the value is one argv element). Never prompts; under `--dry-run` it logs the key
 * and the target (never the value) and writes nothing.
 */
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

/**
 * Record the screen of an emulator or simulator at native size into `file` (resolved against the
 * repo root). Call `stop()` to finish the file; kit also stops it if the command is interrupted.
 */
export async function startScreenRecording(
  ctx: KitContext,
  target: 'ios' | 'ipad' | 'android',
  device: string,
  file: string,
): Promise<ScreenRecording> {
  const { requireProject } = await import('./cli/command')
  const { startScreenRecording: start } = await import('./lib/devices/record')
  const { root, config } = requireProject(ctx)
  return start({ root, config, flags: ctx.flags, log: ctx.log }, target, device, resolve(root, file))
}
export { recordingExt } from './lib/devices/recording-ext'
export type { ScreenRecording } from './lib/devices/record'

/** Typed identity helper for `kit.config.ts`. Validation happens when kit loads the file. */
export function defineConfig(config: KitConfigInput): KitConfigInput {
  return config
}

/**
 * The device to drive: `device` verbatim, the only running one, a pick among several (`--yes` takes
 * the preferred), or an offer to boot one when none is up (`--yes` boots without asking).
 */
export async function resolveDevice(ctx: StoreCtx, target: DeviceTarget, device?: string): Promise<string> {
  const { root, config } = requireProject(ctx)
  const lib = await import('./lib/devices')
  return lib.resolveDevice({ root, config, flags: ctx.flags, log: ctx.log }, target, device)
}

/** Start the app on `device`. Under `--dry-run` it logs the command and starts nothing. */
export async function launchApp(ctx: StoreCtx, target: DeviceTarget, device: string): Promise<void> {
  const { root, config } = requireProject(ctx)
  const { deviceKind, launchCommand } = await import('./lib/app/install')
  const { runChecked } = await import('./lib/app/build')
  const cmd = launchCommand({ root, config, log: ctx.log }, target, await deviceKind(target, device), device)
  ctx.log.step(cmd.join(' '))
  if (!ctx.flags.dryRun) await runChecked(cmd)
}

/**
 * Replace and remove files in the app's storage on a simulator, emulator or debuggable device. The
 * app is stopped first; every `remove` runs, then each `copy` replaces its `to` (`from` is an
 * absolute path here, and a directory's contents replace `to`). Paths in the app are relative to the
 * iOS data container or Android `/data/data/<package>`, as in `fixtures.files`. Refuses a physical
 * iPhone or iPad; under `--dry-run` logs the plan and writes nothing. Returns the device id to use
 * afterwards: an emulator can come back under another serial after `adb root`.
 */
export async function pushAppFiles(
  ctx: StoreCtx,
  target: DeviceTarget,
  device: string,
  changes: AppFileChanges,
): Promise<{ device: string }> {
  const { root, config } = requireProject(ctx)
  const lib = await import('./lib/fixtures/files')
  return lib.pushAppFiles({ root, config, flags: ctx.flags, log: ctx.log }, target, device, changes)
}

/**
 * The text of a file in the app's storage (a path relative to the iOS data container or Android
 * `/data/data/<package>`), or undefined when the file is absent. Storage that cannot be reached (not
 * installed, not debuggable, the device gone) throws.
 */
export async function readAppFile(
  ctx: StoreCtx,
  target: DeviceTarget,
  device: string,
  path: string,
): Promise<string | undefined> {
  const { root, config } = requireProject(ctx)
  const lib = await import('./lib/fixtures/files')
  return lib.readAppFile({ root, config, flags: ctx.flags, log: ctx.log }, target, device, path)
}
