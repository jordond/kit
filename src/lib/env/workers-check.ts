import type { KitConfig } from '../../config/schema'
import { ensureWrangler, parseSecretNames, pinCloudflareAccount, wrangler } from '../cloudflare'
import { ExitCode, KitError } from '../errors'
import { runPiped } from '../proc'
import { redact } from '../secrets'
import { workerSecrets } from './worker-secrets'

/** One target's deployed secrets against `env.workerSecrets[target]`. */
export interface WorkerCheck {
  status: 'ok' | 'missing' | 'error'
  missing: string[]
  /** Optional names the Worker lacks: a warning, the status stays `ok`. */
  optionalMissing: string[]
  error?: string
}

/** The targets to check: the named ones, else every one in `env.workerSecrets`. Unknown name → usage error. */
export function workerCheckTargets(config: KitConfig, named: string[]): string[] {
  const known = Object.keys(config.env?.workerSecrets ?? {})
  if (!known.length) {
    throw new KitError(
      'No env.workerSecrets to check',
      'Add env.workerSecrets in kit.config.ts',
      ExitCode.usage,
    )
  }
  const unknown = named.filter((n) => !known.includes(n))
  if (unknown.length) {
    throw new KitError(
      `No env.workerSecrets for ${unknown.map((n) => `"${n}"`).join(', ')}`,
      `Targets with secrets: ${known.join(', ')}`,
      ExitCode.usage,
    )
  }
  return named.length ? [...new Set(named)] : known
}

/** Last lines of wrangler's stderr (stdout when stderr is empty), redacted. */
const tail = (s: string) => redact(s.trim().split('\n').slice(-3).join('\n'))

/**
 * `wrangler secret list --format json` per target (from the target's dir, account pinned), compared
 * by name with `env.workerSecrets`. A list that can't be read is an `error`, never a pass.
 */
export async function checkWorkerSecrets(
  ctx: Parameters<typeof ensureWrangler>[0],
  root: string,
  config: KitConfig,
  targets: string[],
  wranglerEnv?: string,
): Promise<Record<string, WorkerCheck>> {
  await ensureWrangler(ctx, root, config, targets)
  pinCloudflareAccount(root, config)
  const out: Record<string, WorkerCheck> = {}
  for (const target of targets) {
    const keys = workerSecrets(config, target)
    const w = wrangler(
      root,
      config,
      target,
      'secret',
      'list',
      '--format',
      'json',
      ...(wranglerEnv ? ['--env', wranglerEnv] : []),
    )
    const r = await runPiped(w.cmd, { cwd: w.cwd })
    if (r.code !== 0) {
      out[target] = {
        status: 'error',
        missing: [],
        optionalMissing: [],
        error: tail(r.stderr || r.stdout) || `wrangler exited ${r.code}`,
      }
      continue
    }
    const have = new Set(parseSecretNames(r.stdout))
    const lacking = keys.filter((k) => !have.has(k.name))
    const missing = lacking.filter((k) => !k.optional).map((k) => k.name)
    const optionalMissing = lacking.filter((k) => k.optional).map((k) => k.name)
    out[target] = { status: missing.length ? 'missing' : 'ok', missing, optionalMissing }
  }
  return out
}
