import type { Flags } from '../cli/command'
import { ExitCode, KitError } from './errors'

/**
 * clack prompts on stderr, TTY and CI aware (brewd `lib/prompt.ts`, ported).
 * Without a terminal kit never prompts: confirmations error with a `--yes` hint, input prompts
 * error naming what to set instead. Collect answers before starting a steps tree, never during.
 */

type PromptFlags = Pick<Flags, 'interactive' | 'yes'>

const out = { output: process.stderr }

/**
 * A prompt can land after a minutes-long step; whatever was typed meanwhile is still queued in the
 * tty and would be read as the answer. Discard it before asking.
 */
export async function drainTypeahead(): Promise<void> {
  const stdin = process.stdin
  if (!stdin.isTTY) return
  const discard = (): void => {}
  stdin.setRawMode(true)
  stdin.on('data', discard)
  stdin.resume()
  await Bun.sleep(50)
  stdin.off('data', discard)
  stdin.pause()
  stdin.setRawMode(false)
}

function cancelled(): never {
  throw new KitError('Cancelled', undefined, ExitCode.interrupted)
}

function noTty(what: string, hint: string): never {
  throw new KitError(`Cannot ${what} without a terminal`, hint, ExitCode.usage)
}

/** Yes/no. `--yes` answers yes (unless `force` is set, for prod). */
export async function confirm(
  flags: PromptFlags,
  message: string,
  opts: { initial?: boolean; force?: boolean } = {},
): Promise<boolean> {
  if (flags.yes && !opts.force) return true
  if (!flags.interactive) noTty('confirm', opts.force ? 'Run it from a terminal' : 'Re-run with --yes')
  const clack = await import('@clack/prompts')
  await drainTypeahead()
  const answer = await clack.confirm({ message, initialValue: opts.initial ?? false, ...out })
  if (clack.isCancel(answer)) cancelled()
  return answer
}

export async function text(
  flags: PromptFlags,
  message: string,
  opts: {
    initial?: string
    placeholder?: string
    hint?: string
    validate?: (v: string) => string | undefined
  } = {},
): Promise<string> {
  if (!flags.interactive) noTty(`ask "${message}"`, opts.hint ?? 'Pass the value as a flag')
  const clack = await import('@clack/prompts')
  await drainTypeahead()
  const answer = await clack.text({
    message,
    initialValue: opts.initial,
    placeholder: opts.placeholder,
    validate: opts.validate ? (v) => opts.validate!(v ?? '') : undefined,
    ...out,
  })
  if (clack.isCancel(answer)) cancelled()
  return answer
}

/** Masked input for secrets. The value is never echoed. */
export async function password(
  flags: PromptFlags,
  message: string,
  opts: { hint?: string; validate?: (v: string) => string | undefined } = {},
): Promise<string> {
  if (!flags.interactive) noTty(`ask for ${message}`, opts.hint ?? 'Set it in .env')
  const clack = await import('@clack/prompts')
  await drainTypeahead()
  const answer = await clack.password({
    message,
    validate: opts.validate ? (v) => opts.validate!(v ?? '') : undefined,
    ...out,
  })
  if (clack.isCancel(answer)) cancelled()
  return answer
}

export async function select<T extends string>(
  flags: PromptFlags,
  message: string,
  options: { value: T; label?: string; hint?: string }[],
  opts: { initial?: T; hint?: string } = {},
): Promise<T> {
  if (!flags.interactive) noTty(`ask "${message}"`, opts.hint ?? 'Pass the value as a flag')
  const clack = await import('@clack/prompts')
  await drainTypeahead()
  // clack's Option<T> type is conditional on T; the shape above matches it at runtime.
  const answer = await clack.select<T>({
    message,
    options: options as Parameters<typeof clack.select<T>>[0]['options'],
    initialValue: opts.initial,
    ...out,
  })
  if (clack.isCancel(answer)) cancelled()
  return answer as T
}

/** Asks `question` and resolves with the line typed, or null when the person cancels (Ctrl-C, Ctrl-D). */
export type TypedPrompt = (question: string) => Promise<string | null>

export interface TypedConfirmation {
  /** What would be written and where: shown, one line each, before the question. */
  target: readonly string[]
  /** What the person has to type, exactly (surrounding whitespace aside). */
  word: string
  /** A person can answer: `ctx.flags.interactive` (a terminal, not CI, not `--json`). */
  interactive: boolean
  /** How the question is put. Defaults to a line read from the terminal; a test passes its own. */
  prompt?: TypedPrompt
  /** Where `target` is shown. Defaults to stderr. */
  show?: (line: string) => void
}

/**
 * The guard in front of a write no one should reach by pasting an example: the person reads `target`
 * and types `word` to go on. Resolves once they have. No flag skips it, `--yes` included.
 *
 * Throws a {@link KitError} before anything is shown when no one can be asked (exit 2), when the
 * person cancels with Ctrl-C or Ctrl-D (exit 130), and when the answer is anything but `word`
 * (exit 1). Call it before the write, after every check that can refuse without it.
 */
export async function confirmTyped({
  target,
  word,
  interactive,
  prompt = readLine,
  show = (line) => process.stderr.write(`${line}\n`),
}: TypedConfirmation): Promise<void> {
  if (!interactive) {
    noTty('confirm', `A person has to type "${word}", and no flag skips it. Run it from a terminal`)
  }
  for (const line of target) show(line)
  const answer = await prompt(`Type ${word} to go on, anything else stops: `)
  if (answer === null) cancelled()
  if (answer.trim() !== word) {
    throw new KitError(
      'Not confirmed, so nothing was done',
      `The answer has to be "${word}"`,
      ExitCode.failed,
    )
  }
}

/**
 * The line typed at the terminal, or null on Ctrl-C or Ctrl-D. readline takes Ctrl-C itself while
 * it reads, so the interrupt is heard on the reader, not the process.
 */
async function readLine(question: string): Promise<string | null> {
  await drainTypeahead()
  const { createInterface } = await import('node:readline')
  const reader = createInterface({ input: process.stdin, output: process.stderr })
  return new Promise((resolve) => {
    let settled = false
    const settle = (answer: string | null): void => {
      if (settled) return
      settled = true
      reader.close()
      if (answer === null) process.stderr.write('\n')
      resolve(answer)
    }
    reader.on('SIGINT', () => settle(null))
    reader.on('close', () => settle(null))
    reader.question(question, (answer) => settle(answer))
  })
}
