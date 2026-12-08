import type { Args } from 'gunshi'

/** Marks a negative-number token gunshi would read as short flags; stripped again before `run`. */
export const NEGATIVE_MARK = '\u0001'

const NEGATIVE = /^-[0-9.]/

/** Remove the mark from a value, or from every string in an array. */
export function restoreNegatives<T>(value: T): T {
  if (typeof value === 'string') return value.replaceAll(NEGATIVE_MARK, '') as T
  if (Array.isArray(value)) return value.map(restoreNegatives) as T
  return value
}

/**
 * Make `-33.8`-style tokens (before `--`) values instead of short flags, unless the command declares
 * a short flag that is a digit. After a non-boolean long option it becomes `--name=-33.8`; anywhere
 * else it gets NEGATIVE_MARK in front, so gunshi sees a positional. Tokens after `--` are untouched.
 */
export function rewriteNegatives(argv: string[], args: Args): string[] {
  if (Object.values(args).some((a) => a.type !== 'positional' && a.short && /\d/.test(a.short))) return argv
  const valued = new Set(
    Object.entries(args)
      .filter(([, a]) => a.type !== 'positional' && a.type !== 'boolean')
      .map(([name]) => `--${name}`),
  )
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!
    if (tok === '--') {
      out.push(...argv.slice(i))
      break
    }
    const prev = out[out.length - 1]
    if (NEGATIVE.test(tok)) {
      if (prev !== undefined && valued.has(prev)) out[out.length - 1] = `${prev}=${tok}`
      else out.push(NEGATIVE_MARK + tok)
    } else out.push(tok)
  }
  return out
}
