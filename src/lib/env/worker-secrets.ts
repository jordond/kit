import type { KitConfig } from '../../config/schema'

/** One `env.workerSecrets` entry: a Worker secret's name, and whether a missing one is tolerated. */
export interface WorkerSecret {
  name: string
  optional: boolean
}

/** The one reader of `env.workerSecrets[target]`: each entry (a name, or `{ name, optional }`) as a `WorkerSecret`. */
export function workerSecrets(config: KitConfig, target: string): WorkerSecret[] {
  return (config.env?.workerSecrets?.[target] ?? []).map(normalise)
}

/** Every entry of every target, flattened. */
export function allWorkerSecrets(config: KitConfig): WorkerSecret[] {
  return Object.keys(config.env?.workerSecrets ?? {}).flatMap((t) => workerSecrets(config, t))
}

const normalise = (e: string | { name: string; optional?: boolean }): WorkerSecret =>
  typeof e === 'string' ? { name: e, optional: false } : { name: e.name, optional: e.optional === true }
