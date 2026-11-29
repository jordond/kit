import { onCleanup, trackChild } from './cleanup'
import { ExitCode, KitError } from './errors'

/**
 * The one spawn wrapper (ported from brewd `lib/proc.ts`).
 *
 * Children always get an explicit env: `process.env` (which already holds the root `.env`) plus
 * anything registered with `addChildEnv`, e.g. the pinned CLOUDFLARE_ACCOUNT_ID. Bun.spawn would
 * otherwise snapshot the env kit started with.
 */

export type Env = Readonly<Record<string, string | undefined>>

export interface RunOptions {
  cwd?: string
  env?: Env
}

const extraEnv: Record<string, string | undefined> = {}

/** Add variables every later child gets. */
export function addChildEnv(vars: Env): void {
  Object.assign(extraEnv, vars)
}

export function childEnv(env: Env = {}): Record<string, string | undefined> {
  return { ...process.env, ...extraEnv, ...env }
}

function spawn(
  cmd: readonly string[],
  opts: RunOptions,
  stdio: { stdin: 'inherit' | 'ignore' | Blob; stdout: 'inherit' | 'pipe'; stderr: 'inherit' | 'pipe' },
) {
  if (!cmd.length) throw new Error('proc: empty command')
  // Children that don't touch the terminal get their own process group, so an interrupt reaches the
  // whole tree (sh -c → gradlew → java) and no grandchild keeps a pipe open after kit gives up.
  const detached = stdio.stdin !== 'inherit' && stdio.stdout === 'pipe'
  const proc = Bun.spawn([...cmd], { cwd: opts.cwd ?? '.', env: childEnv(opts.env), ...stdio, detached })
  trackChild(proc, detached)
  return proc
}

/** Inherit all stdio, as if run directly. For passthroughs (`kit gradle …`). */
export async function run(cmd: readonly string[], opts: RunOptions = {}): Promise<number> {
  return await spawn(cmd, opts, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }).exited
}

/**
 * Like `run`, but the child's stdout goes to kit's stderr. For `--json` runs that still stream a
 * child's progress: stdout stays free for the one document.
 */
export async function runToStderr(cmd: readonly string[], opts: RunOptions = {}): Promise<number> {
  if (!cmd.length) throw new Error('proc: empty command')
  // fd 2: the child writes straight to kit's stderr. Shares the terminal, so no own process group.
  const proc = Bun.spawn([...cmd], {
    cwd: opts.cwd ?? '.',
    env: childEnv(opts.env),
    stdin: 'inherit',
    stdout: 2,
    stderr: 'inherit',
  })
  trackChild(proc, false)
  return await proc.exited
}

/**
 * Start a child that outlives kit (an Android emulator): its own process group, no terminal, output
 * appended to `logFile`, not tracked for cleanup. The caller watches `exitCode` for an early death.
 */
export function spawnDetached(
  cmd: readonly string[],
  logFile: string,
  opts: RunOptions = {},
): Bun.Subprocess {
  if (!cmd.length) throw new Error('proc: empty command')
  const out = Bun.file(logFile)
  const proc = Bun.spawn([...cmd], {
    cwd: opts.cwd ?? '.',
    env: childEnv(opts.env),
    stdin: 'ignore',
    stdout: out,
    stderr: out,
    detached: true,
  })
  proc.unref()
  return proc
}

/**
 * How a child ended, or undefined while it runs. A child killed by a signal (an emulator that
 * segfaults) has no exit code, so `exitCode` alone reads as still running.
 */
export function exitOf(proc: Pick<Bun.Subprocess, 'exitCode' | 'signalCode'>): string | undefined {
  if (proc.exitCode !== null) return `code ${proc.exitCode}`
  if (proc.signalCode !== null) return `signal ${proc.signalCode}`
  return undefined
}

/**
 * Like `run`, but throws a {@link ProcError} on a non-zero exit.
 *
 * With `separate: true` nothing is printed: stdout and stderr are captured apart and returned, and
 * the error carries the command line, the exit code and what the child wrote to stderr.
 */
export async function runOrThrow(
  cmd: readonly string[],
  opts: RunOptions & { separate: true },
): Promise<{ stdout: string; stderr: string }>
export async function runOrThrow(
  cmd: readonly string[],
  opts?: RunOptions & { separate?: false },
): Promise<void>
export async function runOrThrow(
  cmd: readonly string[],
  opts: RunOptions & { separate?: boolean } = {},
): Promise<{ stdout: string; stderr: string } | void> {
  if (opts.separate) {
    const { code, stdout, stderr } = await runPiped(cmd, opts)
    if (code !== 0) throw new ProcError(cmd, code, stdout, stderr)
    return { stdout, stderr }
  }
  const code = await run(cmd, opts)
  if (code !== 0) throw new ProcError(cmd, code)
}

/** Capture stdout and stderr into one string; print nothing. For steps whose output is noise until they fail. */
export async function runQuiet(
  cmd: readonly string[],
  opts: RunOptions = {},
): Promise<{ code: number; output: string }> {
  const proc = spawn(cmd, opts, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { code: await proc.exited, output: `${stdout}${stderr}` }
}

/** Capture stdout and stderr separately; optional `input` goes to stdin (e.g. a secret value). */
export async function runPiped(
  cmd: readonly string[],
  opts: RunOptions & { input?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdin = opts.input === undefined ? 'ignore' : new Blob([opts.input])
  const proc = spawn(cmd, opts, { stdin, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { code: await proc.exited, stdout, stderr }
}

/**
 * Capture stdout for post-processing; stderr passes through. With `separate: true` stderr is
 * captured too and returned apart from stdout, so a caller can parse one and report the other.
 */
export async function runCapture(
  cmd: readonly string[],
  opts: RunOptions & { stdin?: 'inherit' | 'ignore'; separate: true },
): Promise<{ code: number; stdout: string; stderr: string }>
export async function runCapture(
  cmd: readonly string[],
  opts?: RunOptions & { stdin?: 'inherit' | 'ignore'; separate?: false },
): Promise<{ code: number; stdout: string }>
export async function runCapture(
  cmd: readonly string[],
  opts: RunOptions & { stdin?: 'inherit' | 'ignore'; separate?: boolean } = {},
): Promise<{ code: number; stdout: string; stderr?: string }> {
  const proc = spawn(cmd, opts, {
    stdin: opts.stdin ?? 'ignore',
    stdout: 'pipe',
    stderr: opts.separate ? 'pipe' : 'inherit',
  })
  if (opts.separate) {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
    ])
    return { code: await proc.exited, stdout, stderr }
  }
  const stdout = await new Response(proc.stdout).text()
  return { code: await proc.exited, stdout }
}

/**
 * Stream stdout and stderr line by line to `onLine`, and keep the whole output.
 * Used by steps: the tree shows the tail, failures print everything.
 */
export async function runLines(
  cmd: readonly string[],
  opts: RunOptions & { onLine?: (line: string) => void; mute?: RegExp } = {},
): Promise<{ code: number; output: string }> {
  const proc = spawn(cmd, opts, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const out: string[] = []
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    let carry = ''
    const emit = (line: string) => {
      if (opts.mute?.test(line)) return
      out.push(line)
      opts.onLine?.(line)
    }
    for await (const chunk of stream) {
      const lines = (carry + decoder.decode(chunk, { stream: true })).split(/\r?\n/)
      carry = lines.pop() ?? ''
      for (const l of lines) emit(l)
    }
    if (carry) emit(carry)
  }
  await Promise.all([
    pump(proc.stdout as ReadableStream<Uint8Array>),
    pump(proc.stderr as ReadableStream<Uint8Array>),
  ])
  return { code: await proc.exited, output: out.join('\n') }
}

/**
 * For dev servers the user stops with Ctrl-C. The terminal already signalled the child; a Ctrl-C
 * here is the user asking to stop, not a failure, so it returns 0. Restores the tty after.
 */
export async function runInteractive(cmd: readonly string[], opts: RunOptions = {}): Promise<number> {
  const proc = spawn(cmd, opts, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
  let stopped = false
  const onInt = () => {
    stopped = true
  }
  process.on('SIGINT', onInt)
  const off = onCleanup(restoreTty)
  try {
    const code = await proc.exited
    return stopped ? 0 : code
  } finally {
    process.off('SIGINT', onInt)
    off()
    restoreTty()
  }
}

/**
 * A child killed mid-flight can leave the terminal in raw mode with the cursor hidden and kitty
 * key encoding pushed; the next prompt then echoes escape replies.
 */
export function restoreTty(): void {
  if (!process.stdin.isTTY) return
  Bun.spawnSync(['stty', 'sane'], { stdin: 'inherit', stdout: 'ignore', stderr: 'ignore' })
  if (process.stderr.isTTY) process.stderr.write('\x1b[<u\x1b[?25h')
}

/**
 * A child that exited non-zero. `stderr` is set when the two outputs were captured apart
 * (`runOrThrow(cmd, { separate: true })`): `output` is then stdout alone, and the message ends with
 * what the child wrote to stderr (or to stdout, when stderr is empty).
 */
export class ProcError extends Error {
  constructor(
    readonly cmd: readonly string[],
    readonly code: number,
    readonly output?: string,
    readonly stderr?: string,
  ) {
    const said = stderr === undefined ? '' : stderr.trim() || (output ?? '').trim()
    super(`${cmd.join(' ')} exited with ${code}${said ? `: ${said}` : ''}`)
    this.name = 'ProcError'
  }
}

/**
 * The command line that runs this same kit with `argv`: how a repo command uses a built-in with the
 * built-in's own flags (`kitArgv('shots', 'pages', page, '--out', dir, '--quiet')`), which
 * `ctx.builtin` cannot set. The child parses its flags and loads the config and `.env` itself, and
 * its exit code is the built-in's. Run it from the repo root (`{ cwd: ctx.root }`).
 */
export function kitArgv(...argv: string[]): string[] {
  const self = process.argv[1]
  if (!self) throw new KitError('Cannot find the running kit to start it again', undefined, ExitCode.failed)
  // `--no-env-file`: kit reads `.env` itself; Bun's own loading would expand `$` in values.
  return [process.execPath, '--no-env-file', self, ...argv]
}

/** `sh -c` for a config command string, with extra args passed as "$@". */
export function shell(command: string, extra: readonly string[] = []): string[] {
  return extra.length ? ['sh', '-c', `${command} "$@"`, 'sh', ...extra] : ['sh', '-c', command]
}
