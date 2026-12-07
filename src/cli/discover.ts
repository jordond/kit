import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Args } from 'gunshi'
import { registerSelf } from '../config/load'
import { ExitCode, KitError } from '../lib/errors'
import { globalArgs, type KitCommand, markRepoCommand } from './command'

export interface RepoCommandFile {
  /** Command path, e.g. ['whale', 'sfx'] for .kit/commands/whale/sfx.ts */
  path: string[]
  file: string
}

/** List repo command files. Glob only; nothing is imported. */
export function listRepoCommands(root: string): RepoCommandFile[] {
  const dir = join(root, '.kit', 'commands')
  const glob = new Bun.Glob('**/*.ts')
  const out: RepoCommandFile[] = []
  try {
    for (const rel of glob.scanSync({ cwd: dir, onlyFiles: true })) {
      if (rel.endsWith('.d.ts') || rel.split('/').some((s) => s.startsWith('_'))) continue
      out.push({ path: rel.replace(/\.ts$/, '').split('/'), file: join(dir, rel) })
    }
  } catch {
    return []
  }
  return out.sort((a, b) => a.path.join(' ').localeCompare(b.path.join(' ')))
}

/** Shorts kit parses itself: gunshi's `-h`/`-V` and every global flag's. */
const RESERVED_SHORTS = new Set<string>([
  'h',
  'V',
  ...Object.values(globalArgs).flatMap((a) => ('short' in a ? [a.short] : [])),
])
const GLOBALS: Record<string, { type: string; short?: string }> = globalArgs

/**
 * The reserved names `args` declares, in declaration order: `--json` (a flag by name), `-n` (a flag
 * by short) or `<version>` (a positional). A global flag redeclared with its own type and no other
 * short is the same flag and passes (it ran before kit reserved them); `help`, `version`, another
 * type, or a reserved short on any other flag fail.
 */
export function reservedArgs(args: Args | undefined): string[] {
  const out: string[] = []
  for (const [name, def] of Object.entries(args ?? {})) {
    const global = Object.hasOwn(GLOBALS, name) ? GLOBALS[name] : undefined
    if (def.type === 'positional') {
      if (global || name === 'help' || name === 'version') out.push(`<${name}>`)
    } else if (name === 'help' || name === 'version') out.push(`--${name}`)
    else if (global) {
      if (def.type !== global.type || (def.short !== undefined && def.short !== global.short)) {
        out.push(`--${name}`)
      }
    } else if (def.short && RESERVED_SHORTS.has(def.short)) out.push(`-${def.short}`)
  }
  return out
}

export async function importRepoCommand(f: RepoCommandFile): Promise<KitCommand<Args>> {
  registerSelf()
  const mod = await import(pathToFileURL(f.file).href)
  const cmd = mod.default as KitCommand<Args> | undefined
  if (!cmd || typeof cmd.run !== 'function') {
    throw new KitError(
      `${f.file} does not default-export a command`,
      'export default defineCommand({ description, run })',
    )
  }
  const reserved = cmd.passthrough ? [] : reservedArgs(cmd.args)
  if (reserved.length) {
    const rel = f.file.includes('/.kit/commands/')
      ? f.file.slice(f.file.lastIndexOf('/.kit/commands/') + 1)
      : f.file
    const first = reserved[0]!
    throw new KitError(
      first.startsWith('<')
        ? `${rel} declares the positional ${first}, a name kit reserves`
        : `${rel} declares ${first}, a flag kit reserves`,
      'Rename it. Reserved: --help/-h, --version/-V, --json, --dry-run/-n, --yes/-y, --verbose/-v, --quiet/-q, --bail. A global flag may be redeclared only with the same type and no other short',
      ExitCode.usage,
    )
  }
  markRepoCommand(cmd)
  return cmd
}
