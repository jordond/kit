import { ExitCode, KitError } from '../errors'

/**
 * `java.util.Properties` lines, for `env.outputs` files named `*.properties` (or `format: 'properties'`).
 * Unlike dotenv, Properties never quotes: a `"` stays in the value and `\` starts an escape. So the
 * value is escaped instead: `\` as `\\`; newline, carriage return, tab and form feed as `\n \r \t \f`;
 * a leading space as `\ `; every UTF-16 unit outside 0x20-0x7E as `\uXXXX`. `=`, `:`, `#` and `!`
 * inside a value need no escape. A name is `[A-Za-z0-9_.-]+`.
 */

const NAME = /^[A-Za-z0-9_.-]+$/

export const isPropertiesName = (name: string): boolean => NAME.test(name)

/** The escaped value, as it goes after `NAME=`. */
export function propertiesValue(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!
    const code = value.charCodeAt(i)
    if (ch === '\\') out += '\\\\'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (ch === '\f') out += '\\f'
    else if (ch === ' ' && i === 0) out += '\\ '
    else if (code < 0x20 || code > 0x7e) out += `\\u${code.toString(16).padStart(4, '0')}`
    else out += ch
  }
  return out
}

/** Throws exit 3 naming `path` (never a value) for a name a properties file cannot hold. */
export function assertPropertiesName(name: string, path = 'a properties output'): void {
  if (!isPropertiesName(name)) {
    throw new KitError(
      `Invalid properties name "${name}" in ${path}`,
      'Properties names are letters, digits, `_`, `.` and `-`',
      ExitCode.config,
    )
  }
}

/** `NAME=value` (no line ending). Throws exit 3 naming `path` (never the value) for an invalid name. */
export function propertiesLine(name: string, value: string, path = 'a properties output'): string {
  assertPropertiesName(name, path)
  return `${name}=${propertiesValue(value)}`
}

function unescape(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (ch !== '\\' || i === raw.length - 1) {
      out += ch
      continue
    }
    const next = raw[++i]!
    if (next === 'n') out += '\n'
    else if (next === 'r') out += '\r'
    else if (next === 't') out += '\t'
    else if (next === 'f') out += '\f'
    else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 1, i + 5))) {
      out += String.fromCharCode(Number.parseInt(raw.slice(i + 1, i + 5), 16))
      i += 4
    } else out += next
  }
  return out
}

/** Parse a properties file into name → value; `# NAME=` placeholders read as ''. */
export function parseProperties(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    const placeholder = /^#\s*([A-Za-z0-9_.-]+)=\s*$/.exec(line.trim())
    if (placeholder) {
      out[placeholder[1]!] = ''
      continue
    }
    if (/^\s*[#!]/.test(line)) continue
    const m = /^\s*([A-Za-z0-9_.-]+)\s*[=:]\s*(.*)$/.exec(line)
    if (m) out[m[1]!] = unescape(m[2]!)
  }
  return out
}
