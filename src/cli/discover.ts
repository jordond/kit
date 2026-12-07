import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Args } from 'gunshi'
import { registerSelf } from '../config/load'
import { ExitCode, KitError } from '../lib/errors'
import { globalArgs, type KitCommand } from './command'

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

/** Names and shorts kit parses itself: gunshi's `help`/`version` and every global flag. */
const RESERVED_NAMES = new Set<string>(['help', 'version', ...Object.keys(globalArgs)])
const RESERVED_SHORTS = new Set<string>([
  'h',
  'V',
  ...Object.values(globalArgs).flatMap((a) => ('short' in a ? [a.short] : [])),
])

/** The reserved flags `args` declares, as `--json` (by name) or `-n` (by short), in declaration order. */
export function reservedArgs(args: Args | undefined): string[] {
  const out: string[] = []
  for (const [name, def] of Object.entries(args ?? {})) {
    if (RESERVED_NAMES.has(name)) out.push(`--${name}`)
    else if (def.short && RESERVED_SHORTS.has(def.short)) out.push(`-${def.short}`)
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
    throw new KitError(
      `${rel} declares ${reserved[0]}, a flag kit reserves`,
      'Rename it. Reserved: --help/-h, --version/-V, --json, --dry-run/-n, --yes/-y, --verbose/-v, --quiet/-q, --bail',
      ExitCode.usage,
    )
  }
  return cmd
}
