import { ExitCode, KitError } from './errors'

/** A program a command needs on PATH, and the package that provides it. */
export interface Tool {
  /** The executable's name (`magick`). */
  name: string
  /** Homebrew formula; defaults to `name`. */
  brew?: string
  /** apt package; defaults to `name`. */
  apt?: string
}

/**
 * Throws a {@link KitError} (exit 4) naming every one of `tools` that is not on PATH, with one
 * install line per package manager, so a command reports all it lacks in one go. `command` is how
 * the user ran it (`kit icons`).
 */
export function requireTools(
  command: string,
  tools: readonly Tool[],
  which: (bin: string) => string | null = Bun.which,
): void {
  const missing = tools.filter((tool) => which(tool.name) === null)
  if (!missing.length) return
  const packages = (of: (tool: Tool) => string) => [...new Set(missing.map(of))].join(' ')
  throw new KitError(
    `${command} needs ${missing.map((tool) => tool.name).join(', ')} on PATH`,
    `brew install ${packages((t) => t.brew ?? t.name)}, or apt install ${packages((t) => t.apt ?? t.name)}`,
    ExitCode.precondition,
  )
}
