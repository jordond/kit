import type { Args, ArgValues, Command } from 'gunshi'
import type { KitConfig } from '../config/schema'
import { restoreNegatives } from './negative'
import { ExitCode, KitError } from '../lib/errors'
import { type Logger, log } from '../lib/log'

export type Group = 'Develop' | 'Quality' | 'Release' | 'Infra' | 'Setup' | (string & {})

/** Flags every command accepts. */
export const globalArgs = {
  json: { type: 'boolean', description: 'Write one JSON document to stdout; no prompts or animation' },
  'dry-run': { type: 'boolean', short: 'n', description: 'Plan and run read-only steps; skip mutations' },
  yes: { type: 'boolean', short: 'y', description: 'Accept confirmations (never skips prod)' },
  'yes-prod': { type: 'boolean', description: 'Skip the typed "prod" confirmation for production changes' },
  verbose: { type: 'boolean', short: 'v', description: 'Stream all child output' },
  quiet: { type: 'boolean', short: 'q', description: 'Errors and summary only' },
  bail: { type: 'boolean', description: 'Stop at the first failure' },
} as const satisfies Args

export interface Flags {
  json: boolean
  dryRun: boolean
  yes: boolean
  /** `--yes-prod`: the typed "prod" confirmation passes without a terminal. */
  yesProd?: boolean
  verbose: boolean
  quiet: boolean
  bail: boolean
  /** True when prompts are allowed: stdin and stderr are TTYs, not CI, not --json. */
  interactive: boolean
  ci: boolean
}

export interface KitContext<A extends Args = Args> {
  root: string | undefined
  config: KitConfig | undefined
  /** Where the user ran kit (after `--cwd`). Same as `process.cwd()` unless the command sets `cwd: 'root'`. */
  callerCwd: string
  args: ArgValues<A>
  /** Positional arguments after the command path (`kit test api web` → ['api', 'web']). */
  positionals: string[]
  /** Arguments after `--`. */
  rest: string[]
  flags: Flags
  log: Logger
  /** Child-output lines to drop, set through `ctx.builtin(path, { mute })`; built-ins pass it to their steps. */
  mute?: RegExp
  /**
   * Run the built-in at `path` (`'test'`, `'release ios'`) with this context: how an `override: true`
   * repo command wraps the built-in it replaces.
   */
  builtin(path: string | string[], options?: BuiltinOptions): Promise<void>
}

/** What `ctx.builtin` changes for the built-in it runs; each field defaults to the caller's. */
export interface BuiltinOptions {
  /** Drop matching child-output lines (linker noise) from the step tree and failure reports. */
  mute?: RegExp
  args?: Record<string, unknown>
  positionals?: string[]
  rest?: string[]
}

/** Declared as a method so a command with its own `args` still fits `KitCommand<Args>`, as `run` does. */
export type RemoteCheck<A extends Args = Args> = { check(ctx: KitContext<A>): boolean }['check']

export interface KitCommand<A extends Args = Args> {
  description: string
  args?: A
  examples?: string
  group?: Group
  /** Env vars that must be set; checked before run (exit 3). */
  requiresEnv?: string[]
  /**
   * The command reaches the Cloudflare account (deploys, tails, writes a deployed store): `true`, or
   * a check of the parsed invocation (`(ctx) => !!ctx.args.remote`). With
   * `cloudflare.accountId: 'from-env'` kit then refuses to run it (exit 3) unless
   * CLOUDFLARE_ACCOUNT_ID names one account, and pins that id for every child. In a repo command,
   * any other `cloudflare.accountId` (a literal id, `'from-wrangler'`) is pinned for every child
   * too, and `'from-wrangler'` exits 3 when the worker's wrangler config has no `account_id`.
   * `--help` never refuses.
   */
  remote?: boolean | RemoteCheck<A>
  /** Repo commands only: replace the built-in with the same path. */
  override?: boolean
  /** Every token after the command path reaches `run` as `rest`, untouched (`kit gradle --help`); kit parses no flags. */
  passthrough?: boolean
  /**
   * Where `run` starts (a passthrough's child included): `'caller'` (default) is the directory the
   * user ran kit from; `'root'` is the repo root, with the caller's directory in `ctx.callerCwd` and
   * `INIT_CWD` (when unset). Resolve user-given paths against `ctx.callerCwd`.
   */
  cwd?: 'root' | 'caller'
  run(ctx: KitContext<A>): unknown | Promise<unknown>
}

/** Define a kit command. Heavy imports belong inside `run` so loading the file stays cheap. */
export function defineCommand<const A extends Args>(command: KitCommand<A>): KitCommand<A> {
  return command
}

export interface Runtime {
  root: string | undefined
  config: KitConfig | undefined
}

const repoCommands = new WeakSet<object>()

/** Mark a command as a repo command (`.kit/commands`): the gate pins any `accountId` for these only. */
export function markRepoCommand(cmd: KitCommand<Args>): void {
  repoCommands.add(cmd)
}

/**
 * The gate in front of every command's `run` (dispatch, passthrough and `ctx.builtin` alike). A
 * command whose `remote` holds for this invocation gets the account pinned for every child:
 * - `cloudflare.accountId: 'from-env'`: any command is refused (exit 3) unless
 *   CLOUDFLARE_ACCOUNT_ID names one account.
 * - a literal id or `'from-wrangler'`: a repo command is pinned here (`'from-wrangler'` exits 3
 *   without an `account_id`). A built-in keeps pinning where it runs wrangler, so its outcome
 *   (`--dry-run`, usage errors) is as it was.
 * Without an `accountId`, a local command, and a passthrough asked for help all go straight through.
 */
export async function guardRemote(
  cmd: KitCommand<Args>,
  ctx: KitContext,
  path: readonly string[],
): Promise<void> {
  if (!cmd.remote || !ctx.root || !ctx.config?.cloudflare?.accountId) return
  // kit's own `--help` never reaches `run`; a passthrough's goes to the tool, which only prints.
  if (cmd.passthrough && ctx.rest.some((arg) => arg === '--help' || arg === '-h')) return
  if (cmd.remote !== true && !cmd.remote(ctx)) return
  const { ACCOUNT_VARIABLE, pinCloudflareAccount, requireEnvAccount } = await import('../lib/cloudflare')
  if (ctx.config.cloudflare.accountId !== 'from-env') {
    if (repoCommands.has(cmd)) pinCloudflareAccount(ctx.root, ctx.config)
    return
  }
  const { addChildEnv } = await import('../lib/proc')
  addChildEnv({ [ACCOUNT_VARIABLE]: requireEnvAccount(ctx.root, `kit ${path.join(' ')}`) })
}

/** guardRemote, then enter the repo root for `cwd: 'root'` commands, then `run`. */
export async function runCommand(
  cmd: KitCommand<Args>,
  ctx: KitContext,
  path: readonly string[],
): Promise<void> {
  await guardRemote(cmd, ctx, path)
  if (cmd.cwd === 'root' && ctx.root) {
    process.env.INIT_CWD ??= ctx.callerCwd
    process.chdir(ctx.root)
  }
  await cmd.run(ctx)
}

/** Complete a context with `builtin`; `callerCwd` defaults to the current directory. */
export function withBuiltin(
  input: Omit<KitContext, 'builtin' | 'callerCwd'> & { callerCwd?: string },
): KitContext {
  const base = { ...input, callerCwd: input.callerCwd ?? process.cwd() }
  return {
    ...base,
    async builtin(path, options = {}) {
      const want = (typeof path === 'string' ? path.split(' ') : path).filter(Boolean)
      const { builtins } = await import('./builtins')
      const entry = builtins.find((b) => b.path.join(' ') === want.join(' '))
      if (!entry) throw new KitError(`No built-in \`kit ${want.join(' ')}\``, 'Run `kit --help` to list them')
      const cmd = (await entry.load()).default
      const ctx = withBuiltin({
        ...base,
        args: (options.args ?? base.args) as ArgValues<Args>,
        positionals: options.positionals ?? base.positionals,
        rest: options.rest ?? base.rest,
        mute: options.mute ?? base.mute,
      })
      await guardRemote(cmd, ctx, want)
      await cmd.run(ctx)
    },
  }
}

/** gunshi includes the subcommand tokens in positionals; drop them. */
function stripPath(positionals: string[], path: readonly string[] = []): string[] {
  let i = 0
  while (i < path.length && positionals[i] === path[i]) i++
  return positionals.slice(i)
}

/** Root and config, or exit 3 when kit runs outside a project. */
export function requireProject(ctx: Pick<KitContext, 'root' | 'config'>): {
  root: string
  config: KitConfig
} {
  if (!ctx.root || !ctx.config) {
    throw new KitError(
      'No kit.config.ts found here or in any parent directory',
      'Run `kit init`',
      ExitCode.config,
    )
  }
  return { root: ctx.root, config: ctx.config }
}

export function computeFlags(values: Record<string, unknown>): Flags {
  const ci = process.env.CI === 'true' || process.env.CI === '1'
  const json = values.json === true
  return {
    json,
    dryRun: values['dry-run'] === true,
    yes: values.yes === true,
    yesProd: values['yes-prod'] === true,
    verbose: values.verbose === true,
    quiet: values.quiet === true,
    bail: values.bail === true,
    ci,
    interactive: !json && !ci && !process.env.KIT_NO_INPUT && !!process.stdin.isTTY && !!process.stderr.isTTY,
  }
}

/**
 * A boolean flag that defaults to true can only be turned off as `--no-<flag>`, so it takes the
 * negation unless the command says `negatable: false`.
 */
export function negatableDefaults(args: Args | undefined): Args {
  return Object.fromEntries(
    Object.entries(args ?? {}).map(([name, arg]) => [
      name,
      arg.type === 'boolean' && arg.default === true && arg.negatable === undefined
        ? { ...arg, negatable: true }
        : arg,
    ]),
  )
}

/** A gunshi command plus what kit's usage renderer reads. */
export type KitGunshiCommand = Command & { group?: string; passthrough?: boolean }

/** A positional with its own `parse` sees the value without NEGATIVE_MARK. */
function restoringParse(args: Args): Args {
  return Object.fromEntries(
    Object.entries(args).map(([name, arg]) => {
      const parse = (arg as { parse?: (v: string) => unknown }).parse
      return [
        name,
        arg.type === 'positional' && parse
          ? { ...arg, parse: (v: string) => parse(restoreNegatives(v)) }
          : arg,
      ]
    }),
  )
}

/** Adapt a kit command to a gunshi command. */
export function toGunshi(name: string, cmd: KitCommand<Args>, rt: Runtime): KitGunshiCommand {
  return {
    name,
    description: cmd.description,
    examples: cmd.examples,
    // A passthrough parses no flags of its own; gunshi only sees it for `kit <path> --help`.
    args: cmd.passthrough ? {} : { ...globalArgs, ...restoringParse(negatableDefaults(cmd.args)) },
    group: cmd.group,
    passthrough: cmd.passthrough,
    run: async (ctx) => {
      const positionals = stripPath(ctx.positionals, ctx.commandPath).map(restoreNegatives)
      const declared = Object.values(cmd.args ?? {}).filter((a) => a.type === 'positional')
      if (declared.length && !declared.some((a) => a.multiple) && positionals.length > declared.length) {
        throw new KitError(
          `Unexpected argument "${positionals[declared.length]}"`,
          `Run \`kit ${(ctx.commandPath?.length ? ctx.commandPath : [name]).join(' ')} --help\``,
          ExitCode.usage,
        )
      }
      const missing = (cmd.requiresEnv ?? []).filter((k) => !process.env[k])
      if (missing.length) {
        throw new KitError(
          `Missing env: ${missing.join(', ')}`,
          'Add them to .env or run `kit env init`',
          ExitCode.config,
        )
      }
      const kitCtx = withBuiltin({
        root: rt.root,
        config: rt.config,
        args: Object.fromEntries(
          Object.entries(ctx.values).map(([k, v]) => [k, restoreNegatives(v)]),
        ) as ArgValues<Args>,
        positionals,
        rest: ctx.rest,
        flags: computeFlags(ctx.values),
        log,
      })
      await runCommand(cmd, kitCtx, ctx.commandPath?.length ? ctx.commandPath : [name])
    },
  } as KitGunshiCommand
}
