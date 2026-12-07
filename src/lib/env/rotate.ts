import { randomBytes, randomUUID } from 'node:crypto'
import type { KitConfig } from '../../config/schema'
import { dotenvEncode, dotenvLine } from '../dotenv'
import { registerSecret } from '../secrets'
import { githubHolds, githubScopesHolding, hasGithubSecrets } from './github-config'
import { workerSecrets } from './worker-secrets'
import { GITHUB } from './push'
import type { PushSelection } from './push-run'
import type { EnvGenerate } from './schema'

/**
 * `kit env rotate`: mint a new value for a key whose schema declares `.meta({ generate })`, rewrite
 * its `.env` line, and work out which remotes hold the key. Pure apart from the random source; the
 * command does the file write, the render and the push.
 */

/** A fresh value, registered for redaction before it is returned. */
export function generateValue(spec: EnvGenerate): string {
  const value =
    spec.kind === 'uuid'
      ? randomUUID()
      : randomBytes(spec.length).toString(spec.kind === 'hex' ? 'hex' : 'base64url')
  registerSecret(value)
  return value
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Replace the value on `KEY=…` lines and leave everything else as it was: comments (a trailing
 * ` # note` after the value too), order, other keys, `export`, spacing around `=`, the quote style
 * and the file's line endings; the new value is quoted when it needs it. A `#` inside quotes is part of the value, not a comment. A key the
 * file lacks is appended as its own line. A commented `# KEY=` is a comment, not the key.
 */
export function rewriteKey(text: string, key: string, value: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const re = new RegExp(`^(\\s*(?:export\\s+)?${escapeRe(key)}\\s*=[ \\t]*)(.*)$`)
  let replaced = false
  const lines = text.split('\n').map((line) => {
    const cr = line.endsWith('\r') ? '\r' : ''
    const m = re.exec(cr ? line.slice(0, -1) : line)
    if (!m) return line
    replaced = true
    const rest = m[2]!
    // `KEY= # note`: an empty value and a comment.
    if (rest.startsWith('#')) return `${m[1]!.trimEnd()}${dotenvEncode(key, value, 'env')} ${rest}${cr}`
    // Quoted: the value runs to the closing quote; what follows is blank or a comment.
    const quoted = /^(['"`]).*?\1([ \t]+#.*|[ \t]*)$/.exec(rest)
    if (quoted) return `${m[1]}${dotenvEncode(key, value, 'env', quoted[1])}${quoted[2]}${cr}`
    // Unquoted: the value ends at the first whitespace-then-#, else at trailing whitespace.
    const tail = /[ \t]+#.*$/.exec(rest)?.[0] ?? /[ \t]*$/.exec(rest)?.[0] ?? ''
    return `${m[1]}${dotenvEncode(key, value, 'env')}${tail}${cr}`
  })
  if (replaced) return lines.join('\n')
  const head = text === '' || text.endsWith('\n') ? text : `${text}${eol}`
  return `${head}${dotenvLine(key, value, 'env')}${eol}`
}

/**
 * Remotes that hold `key`: worker targets from `env.workerSecrets`, then `github` when a secret in
 * `env.githubSecrets` takes its value from the key (by name, `from`, or a bundle).
 */
export function destinationsFor(config: KitConfig, key: string): string[] {
  const workers = Object.entries(config.env?.workerSecrets ?? {})
    .filter(([target]) => workerSecrets(config, target).some((s) => s.name === key))
    .map(([target]) => target)
  return githubHolds(config, key) ? [...workers, GITHUB] : workers
}

/**
 * The fewest `kit env push` runs that reach every remote holding `keys`, never widening to a remote
 * that holds none of them. Empty when no remote holds any.
 */
export function pushSelections(config: KitConfig, keys: string[]): PushSelection[] {
  const held = new Set(keys.flatMap((k) => destinationsFor(config, k)))
  // GitHub: only the environments that hold a key, unless the repo level holds one too (`--env`
  // cannot name the repo level, so that case pushes every GitHub scope).
  const scopes = keys.flatMap((k) => githubScopesHolding(config, k))
  const environments = [...new Set(scopes.flatMap((s) => (s.environment ? [s.environment] : [])))]
  const github: PushSelection | undefined = !held.has(GITHUB)
    ? undefined
    : scopes.every((s) => s.environment)
      ? { environments }
      : { github: true }
  const all = Object.keys(config.env?.workerSecrets ?? {})
  const workers = all.filter((t) => held.has(t))
  if (!workers.length) return github ? [github] : []
  if (workers.length === 1) return [{ target: workers[0], ...github }]
  if (workers.length === all.length) {
    // Bare push also covers all of GitHub, so it only fits when GitHub as a whole is wanted or is not configured.
    if (github?.github || (!github && !hasGithubSecrets(config))) return [{}]
    return [{ workers: true }, ...(github ? [github] : [])]
  }
  return [...workers.map((target) => ({ target })), ...(github ? [github] : [])]
}
