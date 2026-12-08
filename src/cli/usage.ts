import type { Command, CommandContext } from 'gunshi'
import pc from 'picocolors'

const GROUP_ORDER = ['Develop', 'Quality', 'Release', 'Infra', 'Setup']

type AnyCommand = Command & { group?: string; passthrough?: boolean }

type Positional = { required?: boolean; multiple?: boolean; default?: unknown }

/**
 * `<name>` when required, `[name]` when not, `…` after a `multiple` one. gunshi's rule: a single
 * positional is required unless `required: false` or it has a default; a `multiple` one only when
 * `required: true`.
 */
export function positionalLabel(name: string, a: Positional): string {
  const required = a.multiple ? a.required === true : a.required !== false && a.default === undefined
  const inner = `${name}${a.multiple ? '…' : ''}`
  return required ? `<${inner}>` : `[${inner}]`
}

/** The command at `ctx.commandPath` (undefined at the root) and its children. */
function lookup(ctx: Readonly<CommandContext>): { cmd?: AnyCommand; children: Map<string, AnyCommand> } {
  let level = ctx.env.subCommands as Map<string, AnyCommand> | undefined
  let cmd: AnyCommand | undefined
  for (const seg of ctx.commandPath ?? []) {
    // release-metadata: below the first level gunshi's map starts at the resolved command's parent,
    // not the root, so the leading segments are not in it. Skip those instead of losing the level.
    const found = level?.get(seg)
    if (!found && level) continue
    cmd = found
    const next = cmd?.subCommands
    level = next ? new Map(Object.entries(next) as [string, AnyCommand][]) : undefined
  }
  return { cmd, children: level ?? new Map() }
}

/** Grouped, colourised usage: built-in groups first, then the app's own group. */
export async function renderUsage(ctx: Readonly<CommandContext>): Promise<string> {
  const path = ['kit', ...(ctx.commandPath ?? [])].join(' ')
  const lines: string[] = []
  if (ctx.description) lines.push(ctx.description, '')

  const { cmd: self, children } = lookup(ctx)
  const hasRun = typeof (ctx as unknown as { env: unknown }) === 'object' && ctx.commandPath.length > 0
  const positionals = Object.entries(ctx.args ?? {})
    .filter(([, a]) => a.type === 'positional')
    .map(([name, a]) => ` ${positionalLabel(name, a)}`)
    .join('')
  const tail = self?.passthrough ? ' [args…]' : `${children.size ? ' <command>' : ''}${positionals} [options]`
  lines.push(pc.bold('Usage'), `  ${pc.cyan(path)}${tail}`, '')
  if (self?.passthrough) {
    // kit parses nothing after the path, so its global flags (--json, --dry-run, …) don't apply.
    lines.push(
      'Every argument passes through untouched; kit parses no flags here (no --json).',
      `Only a leading -h/--help shows this; \`${path} <args> --help\` reaches the tool.`,
      '',
    )
  }

  const examples = typeof self?.examples === 'string' ? self.examples : ''
  if (examples) {
    lines.push(pc.bold('Examples'))
    for (const e of examples.split('\n')) lines.push(`  ${e.startsWith('#') ? pc.dim(e) : e}`)
    lines.push('')
  }

  if (children.size) {
    const groups = new Map<string, [string, AnyCommand][]>()
    for (const [name, cmd] of children) {
      if (cmd.internal || cmd.entry || name === ctx.env.name) continue
      const g = ctx.commandPath.length ? 'Commands' : (cmd.group ?? 'Other')
      groups.set(g, [...(groups.get(g) ?? []), [name, cmd]])
    }
    const order = [...groups.keys()].sort((a, b) => {
      const ia = GROUP_ORDER.indexOf(a)
      const ib = GROUP_ORDER.indexOf(b)
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b)
    })
    const width = Math.max(...[...children.keys()].map((n) => n.length)) + 2
    for (const g of order) {
      lines.push(pc.bold(g))
      for (const [name, cmd] of groups.get(g) ?? []) {
        const more = cmd.subCommands ? pc.dim(' …') : ''
        lines.push(`  ${pc.cyan(name.padEnd(width))}${cmd.description ?? ''}${more}`)
      }
      lines.push('')
    }
  }

  const args = Object.entries(ctx.args ?? {})
  if (args.length && (hasRun || !children.size) && !self?.passthrough) {
    lines.push(pc.bold('Options'))
    const rows = args.map(([name, a]) => {
      // A flag that is on by default is only ever typed as its negation, so help shows that it has one.
      const long = a.type === 'boolean' && a.negatable && a.default === true ? `--[no-]${name}` : `--${name}`
      const flag =
        a.type === 'positional' ? positionalLabel(name, a) : `${a.short ? `-${a.short}, ` : '    '}${long}`
      const value = a.type === 'string' || a.type === 'number' || a.type === 'enum' ? ` <${a.type}>` : ''
      return [`${flag}${value}`, a.description ?? ''] as const
    })
    const w = Math.max(...rows.map(([f]) => f.length)) + 2
    for (const [f, d] of rows) lines.push(`  ${f.padEnd(w)}${pc.dim(d)}`)
    lines.push('')
  }
  return lines.join('\n')
}
