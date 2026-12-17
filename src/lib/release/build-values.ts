import type { KitConfig } from '../../config/schema'
import { loadEnvSchema } from '../env/schema'
import { ExitCode, KitError } from '../errors'
import type { Logger } from '../log'
import { registerSecret } from '../secrets'
import { MANIFEST, manifestState } from './build-constants'

/**
 * `release.buildValues`: the public, per-platform values an app is built with (a store key, an API
 * URL). They are checked by name before a release build starts, read from the environment kit hands
 * the build. `kit release` and `kit build --release|--apk` stop on a problem; `kit doctor` warns.
 * Messages carry the key, the rule and the hint, never the value.
 */

/** `kit release … --skip build-values`. */
export const BUILD_VALUES_SKIP = 'build-values'

export type BuildPlatform = 'ios' | 'android'

export interface BuildValueProblem {
  key: string
  kind: 'missing' | 'invalid'
  /** `KEY is missing (docs/store-key.md)`. */
  message: string
}

/** Mask every declared value, whatever its platform: the build's own output may echo any of them. */
export function registerBuildValues(
  config: KitConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  for (const key of Object.keys(config.release?.buildValues ?? {})) registerSecret(env[key]?.trim())
}

/**
 * What is wrong with the values `platforms` need, in config order. A key `env.schema` declares must
 * also pass its rule there, so a format lives in one place; whether a release needs the key is
 * decided here alone, since `.env` may do without it in development.
 */
export async function buildValueProblems(
  root: string,
  config: KitConfig,
  platforms: readonly BuildPlatform[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<BuildValueProblem[]> {
  registerBuildValues(config, env)
  const wanted = Object.entries(config.release?.buildValues ?? {}).filter(
    ([, v]) => !v.platforms || v.platforms.some((p) => platforms.includes(p)),
  )
  if (!wanted.length) return []
  const schema = config.env?.schema ? await loadEnvSchema(root, config) : undefined
  const problems: BuildValueProblem[] = []
  for (const [key, rule] of wanted) {
    const add = (kind: BuildValueProblem['kind'], what: string) =>
      problems.push({ key, kind, message: `${key} ${what}${rule.hint ? ` (${rule.hint})` : ''}` })
    const value = env[key]?.trim()
    if (!value) {
      if (!rule.optional) add('missing', 'is missing')
      continue
    }
    const broken: string[] = []
    if (rule.match !== undefined && !new RegExp(rule.match).test(value)) {
      broken.push(`does not match ${rule.match}`)
    }
    // The schema's own message is left out: a custom one can quote the value.
    if (schema?.validateKey(key, value) !== undefined) {
      broken.push(`fails its rule in ${config.env!.schema}`)
    }
    if (broken.length) add('invalid', broken.join(' and '))
  }
  return problems
}

/**
 * With `release.buildConstants`, throw (exit 4) when the manifest the build reads is not what the config
 * says: the build would generate, and check, something else. It is not written here, because a
 * release builds a clean tree.
 *
 * Throw when a value is missing (exit 3, as a missing release secret) or only invalid (exit 4, as a
 * failed preflight), listing every problem. `warn` reports them instead, for a run that builds nothing.
 */
export async function requireBuildValues(
  root: string,
  config: KitConfig,
  platforms: readonly BuildPlatform[],
  opts: { warn?: Logger } = {},
): Promise<void> {
  const state = manifestState(root, config)
  if (state === 'missing' || state === 'stale') {
    const message = `${MANIFEST} is ${state === 'missing' ? 'missing' : 'out of date with kit.config.ts'}`
    if (!opts.warn)
      throw new KitError(message, 'Run `kit release build-values` and commit it', ExitCode.precondition)
    opts.warn.warn(message)
  }
  const problems = await buildValueProblems(root, config, platforms)
  if (!problems.length) return
  const message = `Missing or invalid build values for ${platforms.join(' and ')}:\n${problems
    .map((p) => `    ${p.message}`)
    .join('\n')}`
  if (opts.warn) {
    opts.warn.warn(message)
    return
  }
  throw new KitError(
    message,
    'Set them in .env (on CI, in the APP_DOTENV secret or the job env)',
    problems.some((p) => p.kind === 'missing') ? ExitCode.config : ExitCode.precondition,
  )
}
