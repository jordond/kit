import { resolve } from 'node:path'
import type { Kind, KitConfig } from '../config/schema'
import { ExitCode, KitError } from './errors'
import { detectPackageManager, packageScripts, runScript } from './pm'
import { type PlannedCommand, selectTargets } from './targets'

/** Kinds with a package.json whose `preview` script serves the production build. */
const PREVIEW_KINDS: readonly Kind[] = ['worker', 'vite', 'astro', 'package', 'custom']

/** Kinds that build an Android app, whose Compose previews kit renders. */
const COMPOSE_KINDS: readonly Kind[] = ['gradle', 'kotlin']

/** The app target `kit preview` renders and the previews it names; undefined for a web target. */
export function composeTarget(
  config: KitConfig,
  positionals: string[],
): { name: string; filters: string[] } | undefined {
  const [name, ...filters] = positionals
  const target = name === undefined ? undefined : config.targets[name]
  return name !== undefined && target && COMPOSE_KINDS.includes(target.kind) ? { name, filters } : undefined
}

/**
 * The command of `kit preview <target>`: the target's `preview` package script with its package
 * manager, `extra` appended. Exactly one JS-kind target; a missing script is an error with a hint.
 */
export function previewCommand(
  root: string,
  config: KitConfig,
  names: string[],
  extra: string[] = [],
): { name: string; command: PlannedCommand } {
  if (names.length !== 1) {
    throw new KitError(
      names.length ? 'kit preview serves one target at a time' : 'kit preview needs a target',
      `e.g. kit preview ${Object.keys(config.targets)[0] ?? '<target>'}; extra args go after --`,
      ExitCode.usage,
    )
  }
  const name = names[0]!
  const picked = selectTargets(config, names).targets[0]
  if (!picked) {
    throw new KitError(`"${name}" is not a target`, 'kit preview serves one target', ExitCode.usage)
  }
  const target = picked[1]
  if (!PREVIEW_KINDS.includes(target.kind)) {
    throw new KitError(
      `Target "${name}" is a ${target.kind} target: kit preview serves worker, vite, astro, package and custom targets, and renders gradle and kotlin ones`,
      undefined,
      ExitCode.usage,
    )
  }
  const dir = resolve(root, target.dir)
  if (!packageScripts(dir)?.preview) {
    throw new KitError(
      `Target "${name}" has no preview script`,
      `Add "preview" to the scripts of ${target.dir}/package.json (e.g. "vite preview"): kit runs it`,
      ExitCode.usage,
    )
  }
  const pm = detectPackageManager(dir, root)
  return {
    name,
    command: { title: `${pm} run preview`, cmd: [...runScript(pm, 'preview'), ...extra], cwd: dir },
  }
}
