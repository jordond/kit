import { type KitConfig, RELEASE_SECRETS_TOKEN } from '../../config/schema'
import { dotenvLine } from '../dotenv'
import { ExitCode, KitError } from '../errors'
import { ANDROID_SECRETS, IOS_SECRETS, releaseSecrets, SENTRY_SECRET } from '../release/creds'
import type { EnvValues } from './schema'

/**
 * `env.githubSecrets` in one shape. The config takes a list (repo level) or
 * `{ repo, environments, bundles }`; everything else reads this model.
 *
 * A secret is a GitHub name plus where its value comes from: the `.env` key of the same name,
 * another key (`{ name, from }`), or a bundle (several `.env` lines written as `KEY=value` lines).
 * `@release` in a list stands for the release secrets of the configured platforms, in its place; a
 * name the same list gives outright keeps its own entry.
 */

export interface GithubBundle {
  pick?: string[]
  match?: string
}

export interface GithubSecret {
  /** The secret's name on GitHub. */
  name: string
  /** The `.env` key holding its value; unset for a bundle. */
  from?: string
  bundle?: GithubBundle
}

export interface GithubScope {
  /** The GitHub environment; undefined is the repo level. */
  environment?: string
  secrets: GithubSecret[]
}

export interface GithubSecretsModel {
  /** The list form: `kit env check` keeps accepting these names in any scope. */
  legacy: boolean
  /** Repo level first, then environments in config order; empty scopes are dropped. */
  scopes: GithubScope[]
  bundles: Record<string, GithubBundle>
}

type Entry = string | { name: string; from: string }

export function githubSecretsModel(config: KitConfig | undefined): GithubSecretsModel {
  const raw = config?.env?.githubSecrets
  const legacy = Array.isArray(raw)
  const form = !raw ? {} : Array.isArray(raw) ? { repo: raw } : raw
  const bundles: Record<string, GithubBundle> = form.bundles ?? {}
  const secret = (e: Entry): GithubSecret => {
    const name = typeof e === 'string' ? e : e.name
    if (Object.hasOwn(bundles, name)) return { name, bundle: bundles[name] }
    return { name, from: typeof e === 'string' ? e : e.from }
  }
  const release = releaseSecrets(config)
  const expand = (entries: Entry[]): GithubSecret[] => {
    const own = new Set(entries.map((e) => (typeof e === 'string' ? e : e.name)))
    const out: GithubSecret[] = []
    for (const e of entries) {
      const add =
        e === RELEASE_SECRETS_TOKEN
          ? [...release.required, ...release.ci].filter((n) => !own.has(n)).map((n) => ({ name: n, from: n }))
          : [secret(e)]
      for (const s of add) if (!out.some((x) => x.name === s.name)) out.push(s)
    }
    return out
  }
  const scopes: GithubScope[] = [
    { secrets: expand(form.repo ?? []) },
    ...Object.entries(form.environments ?? {}).map(([environment, entries]) => ({
      environment,
      secrets: expand(entries),
    })),
  ].filter((s) => s.secrets.length)
  return { legacy, scopes, bundles }
}

export const hasGithubSecrets = (config: KitConfig | undefined): boolean =>
  githubSecretsModel(config).scopes.length > 0

/** `production/NAME` for an environment secret, `NAME` at the repo level. */
export const secretLabel = (environment: string | undefined, name: string): string =>
  environment ? `${environment}/${name}` : name

/** GitHub compares environment names without case. */
export const sameEnvironment = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** `.env` keys the config names outright: plain names, `from` sources and bundle picks. */
export function githubSourceKeys(config: KitConfig | undefined): string[] {
  const model = githubSecretsModel(config)
  return [
    ...new Set([
      ...model.scopes.flatMap((s) => s.secrets.flatMap((x) => (x.from ? [x.from] : []))),
      ...Object.values(model.bundles).flatMap((b) => b.pick ?? []),
    ]),
  ]
}

const bundleRegex = (b: GithubBundle): RegExp | undefined => (b.match ? new RegExp(b.match) : undefined)

/** Does the bundle take `key`? `match` is tried on the key and on `KEY=`. */
export function bundleTakes(b: GithubBundle, key: string): boolean {
  if (b.pick?.includes(key)) return true
  const re = bundleRegex(b)
  return !!re && (re.test(key) || re.test(`${key}=`))
}

/**
 * The keys a bundle writes: `pick` in its order, then `match` hits among `envKeys`, in their order.
 * `envKeys` are the keys the root `.env` file sets, never the process environment: a pattern must
 * not pull a shell or CI variable into a secret.
 */
export function bundleKeys(b: GithubBundle, envKeys: readonly string[]): string[] {
  const picked = b.pick ?? []
  const matched = [...new Set(envKeys)].filter((k) => !picked.includes(k) && bundleTakes(b, k))
  return [...picked, ...matched]
}

/**
 * A bundle's value: one `KEY=value` line per key that has a value, each newline-terminated, quoted
 * as kit writes `.env`. Undefined when no key has a value.
 */
export function bundleValue(
  b: GithubBundle,
  values: EnvValues,
  envKeys: readonly string[],
): string | undefined {
  const lines = bundleKeys(b, envKeys)
    .filter((k) => values[k])
    .map((k) => `${dotenvLine(k, values[k]!, 'env')}\n`)
  return lines.length ? lines.join('') : undefined
}

/** The value `kit env push` sends for a secret; undefined when `.env` has none. An empty bundle throws. */
export function secretValue(
  secret: GithubSecret,
  values: EnvValues,
  envKeys: readonly string[],
): string | undefined {
  if (!secret.bundle) return values[secret.from ?? secret.name] || undefined
  const value = bundleValue(secret.bundle, values, envKeys)
  if (value === undefined) {
    const keys = bundleKeys(secret.bundle, envKeys)
    throw new KitError(
      `Bundle ${secret.name} is empty`,
      keys.length
        ? `Set a value in .env for one of: ${keys.join(', ')}`
        : `No .env key matches ${secret.bundle.match ?? 'its pick list'}; fix env.githubSecrets.bundles.${secret.name}`,
      ExitCode.config,
    )
  }
  return value
}

/** The scopes with a secret that takes its value from `key`. */
export function githubScopesHolding(config: KitConfig | undefined, key: string): GithubScope[] {
  return githubSecretsModel(config).scopes.filter((s) =>
    s.secrets.some((x) => (x.bundle ? bundleTakes(x.bundle, key) : x.from === key)),
  )
}

/** Does any GitHub secret take its value from `key`? */
export const githubHolds = (config: KitConfig | undefined, key: string): boolean =>
  githubScopesHolding(config, key).length > 0

/** Names kit itself defines; a repo's env schema need not declare them. */
const KIT_SECRETS = new Set([
  ...IOS_SECRETS,
  ...ANDROID_SECRETS,
  SENTRY_SECRET,
  'MATCH_GIT_BASIC_AUTHORIZATION',
])

/**
 * With an `env.schema`, a key the config names must be one the schema declares (or a release secret
 * kit defines). The list form's plain names are left alone: they predate this rule.
 */
export function assertGithubKeysKnown(config: KitConfig, schemaKeys: string[]): void {
  const model = githubSecretsModel(config)
  const known = new Set([...schemaKeys, ...KIT_SECRETS])
  const unknown = new Set<string>()
  for (const scope of model.scopes) {
    for (const s of scope.secrets) {
      if (!s.from || known.has(s.from)) continue
      if (model.legacy && s.from === s.name) continue
      unknown.add(s.from)
    }
  }
  for (const b of Object.values(model.bundles))
    for (const k of b.pick ?? []) if (!known.has(k)) unknown.add(k)
  if (unknown.size) {
    throw new KitError(
      `env.githubSecrets names unknown key(s): ${[...unknown].join(', ')}`,
      `Declare them in ${config.env?.schema}, or define a bundle of that name under env.githubSecrets.bundles`,
      ExitCode.config,
    )
  }
}
