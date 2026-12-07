import { resolve } from 'node:path'
import type { KitContext } from './cli/command'
import type { KitConfigInput } from './config/schema'
import type { ScreenRecording } from './lib/devices/record'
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
