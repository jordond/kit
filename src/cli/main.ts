import type { Args, Command } from 'gunshi'
import { cli } from 'gunshi/bone'
import pc from 'picocolors'
import pkg from '../../package.json' with { type: 'json' }
import { findRoot, loadConfig, loadDotEnv } from '../config/load'
import type { KitConfig } from '../config/schema'
import { installSignalHandlers, interrupted, runCleanup } from '../lib/cleanup'
import { ExitCode, KitError } from '../lib/errors'
import { kitBinDir, pathWithKit } from '../lib/kit-copy'
import { emitJson, jsonEmitted, log } from '../lib/log'
import { builtins, groupDescriptions } from './builtins'
import {
  computeFlags,
  globalArgs,
  runCommand,
  type KitCommand,
  type Runtime,
  toGunshi,
  withBuiltin,
} from './command'
import { importRepoCommand, listRepoCommands } from './discover'
import { rewriteNegatives } from './negative'
import { ensureCopy } from './repo-copy'
import { suggest } from './suggest'
import { kitGlobals, SHOW_USAGE } from './plugin'
import { renderUsage } from './usage'

/** Shells `kit completion` supports (mirrors src/commands/completion.ts, kept here so help stays lazy). */
const SHELLS = ['zsh', 'bash', 'fish']

interface Leaf {
  path: string[]
  description: string
  group: string
  source: 'builtin' | 'repo'
  /** Repo command that replaces the built-in with the same path (known once loaded). */
  override?: boolean
  load: () => Promise<KitCommand<Args>>
}

/** Positional tokens before the first flag or `--`. */
function commandTokens(argv: string[]): string[] {
  const out: string[] = []
  for (const a of argv) {
    if (a === '--' || a.startsWith('-')) break
    out.push(a)
  }
  return out
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((s, i) => s === b[i])
const startsWith = (a: string[], prefix: string[]) => prefix.every((s, i) => a[i] === s)

async function collectLeaves(root: string | undefined, config: KitConfig | undefined): Promise<Leaf[]> {
  const appName = config?.name
  const leaves: Leaf[] = builtins.map((b) => ({
    path: b.path,
    description: b.description,
    group: b.group,
    source: 'builtin',
    load: async () => (await b.load()).default,
  }))
  if (!root) return leaves
  // `kit release <service>` for each release.services entry.
  for (const name of Object.keys(config?.release?.services ?? {})) {
    if (leaves.some((l) => l.path[0] === 'release' && l.path[1] === name)) continue
    leaves.push({
      path: ['release', name],
      description: `Release the ${name} service`,
      group: 'Release',
      source: 'builtin',
      load: async () => (await import('../commands/release/service')).serviceCommand(name),
    })
  }
  for (const f of listRepoCommands(root)) {
    leaves.push({
      path: f.path,
      description: '',
      group: appName ?? 'Repo',
      source: 'repo',
      load: () => importRepoCommand(f),
    })
  }
  return leaves
}

/** A group with no description of its own: its subcommand names, sorted, cut at about 60 characters. */
function childNames(children: Leaf[], depth: number): string {
  const names = [...new Set(children.map((l) => l.path[depth] as string))].sort()
  const out: string[] = []
  let len = 0
  for (const n of names) {
    len += n.length + (out.length ? 2 : 0)
    if (len > 60) return `${out.join(', ')} …`
    out.push(n)
  }
  return out.join(', ')
}

/** Build a gunshi subcommand tree. Loaded leaves are real commands; the rest are help-only stubs. */
function buildTree(
  leaves: Leaf[],
  loaded: Map<Leaf, KitCommand<Args>>,
  rt: Runtime,
  depth = 0,
): Record<string, Command> {
  const tree: Record<string, Command> = {}
  const names = [...new Set(leaves.map((l) => l.path[depth] as string))]
  for (const name of names) {
    const here = leaves.filter((l) => l.path[depth] === name)
    const atDepth = here.filter((l) => l.path.length === depth + 1)
    // An overriding repo command takes the built-in's place in help and dispatch.
    const leaf =
      atDepth.find((l) => l.source === 'repo' && (l.override || loaded.get(l)?.override)) ?? atDepth[0]
    const children = here.filter((l) => l.path.length > depth + 1)
    const loadedCmd = leaf ? loaded.get(leaf) : undefined
    const base: Command & { group?: string } = loadedCmd
      ? toGunshi(name, loadedCmd, rt)
      : {
          name,
          description: leaf
            ? leaf.description || loaded.get(leaf)?.description
            : (groupDescriptions[name] ?? childNames(children, depth + 1)),
          group: leaf?.group ?? here[0]?.group,
          // Group node (e.g. `kit release`): show its usage. Unloaded leaves never run.
          run: () => {
            throw SHOW_USAGE
          },
        }
    if (children.length) base.subCommands = buildTree(children, loaded, rt, depth + 1)
    tree[name] = base
  }
  return tree
}

async function ensureRepoCopy(root: string, argv: string[]): Promise<number | undefined> {
  const { kitCopyAt } = await import('../lib/kit-copy')
  return ensureCopy(root, argv, {
    tokens: commandTokens(argv),
    own: kitCopyAt(import.meta.dir),
    skip: Boolean(process.env.KIT_DEV || process.env.KIT_HANDOFF || import.meta.path.endsWith('.ts')),
    log,
  })
}

/** Set when the repo's own kit ran the command: that copy speaks for the run, this one stays quiet. */
let handedOff = false

/** Commands the update notice stays out of: they print scripts, or are the update itself. */
const NO_NOTICE = ['upgrade', 'completion', 'complete']

/** Tell the user when the kit on PATH is behind. Never fails or delays a command. */
async function updateNotice(argv: string[]): Promise<void> {
  const dashdash = argv.indexOf('--')
  const own = dashdash < 0 ? argv : argv.slice(0, dashdash)
  if (handedOff || own.includes('--json') || NO_NOTICE.includes(commandTokens(argv)[0] ?? '')) return
  try {
    const { notifyUpdate } = await import('../lib/self-update')
    notifyUpdate(pkg.version, (msg, hint) => {
      log.warn(msg)
      log.dim(`  › ${hint}`)
    })
  } catch {}
}

/** Repo commands that failed to load, with the reason. Only the command being run may fail the run. */
const broken = new Map<Leaf, string>()

/** Load a leaf for a listing, completion or a help page; a load failure is recorded, not thrown. */
async function tryLoad(l: Leaf): Promise<KitCommand<Args> | undefined> {
  try {
    return await l.load()
  } catch (e) {
    broken.set(l, (e instanceof Error ? e.message : String(e)).split('\n')[0]!)
    return undefined
  }
}

/** Name each broken repo command and why, on stderr. */
function reportBroken(): void {
  for (const [l, why] of broken) log.warn(`.kit/commands/${l.path.join('/')}.ts is broken: ${why}`)
}

async function main(argv: string[]): Promise<number> {
  // The background child `notifyUpdate` starts: ask npm for the latest version, record it, exit.
  if (argv[0] === '__refresh-update-state') {
    await (await import('../lib/self-update')).refreshUpdateState()
    return 0
  }
  const root = findRoot()
  if (root) {
    const code = await ensureRepoCopy(root, argv)
    if (code !== undefined) {
      handedOff = true
      return code
    }
  }
  let config: KitConfig | undefined
  if (root) {
    await loadDotEnv(root)
    // Tab completion must stay quiet: a warning there lands in the middle of the prompt.
    const quiet = ['complete', 'completion'].includes(commandTokens(argv)[0] ?? '')
    config = await loadConfig(root, quiet ? { warn: () => {} } : undefined)
    // `kit …` in a config string or a repo command's child runs the kit that is running.
    const bin = kitBinDir(import.meta.dir)
    // Assigned to process.env (not addChildEnv): a repo command's own later change to PATH must win.
    const path = pathWithKit(bin, process.env.PATH)
    if (path !== undefined) process.env.PATH = path
  }
  const rt: Runtime = { root, config }
  const leaves = await collectLeaves(root, config)
  const tokens = commandTokens(argv)

  const wantsHelp = argv.includes('--help') || argv.includes('-h')

  // `kit completion <shell>` prints a script; the script calls back `kit complete -- <words>`.
  const script = tokens[0] === 'completion' && SHELLS.includes(tokens[1] ?? '') && !wantsHelp
  if (tokens[0] === 'complete' || script) {
    // Completion needs the whole tree with args, so load every command. Only on this path.
    const { default: completion } = await import('@gunshi/plugin-completion')
    const all = new Map<Leaf, KitCommand<Args>>()
    await Promise.all(
      leaves.map(async (l) => {
        const cmd = await tryLoad(l)
        if (cmd) all.set(l, cmd)
      }),
    )
    // The plugin bakes this process's `bun <entry>` into the script; call back through the `kit` on
    // PATH instead, so the launcher picks each project's pinned kit (and works outside a project).
    if (script) Object.defineProperty(process, 'execPath', { value: 'kit', configurable: true })
    await cli(
      script ? ['complete', tokens[1]!] : argv,
      { name: 'kit', run: () => {} },
      {
        name: 'kit',
        version: pkg.version,
        subCommands: buildTree(leaves, all, rt),
        renderUsage: null,
        renderHeader: null,
        plugins: [completion()],
      },
    )
    return 0
  }

  // Resolve the single command to run: longest leaf path that prefixes the tokens. Repo wins only with override.
  const matches = leaves
    .filter((l) => startsWith(tokens, l.path))
    .sort((a, b) => b.path.length - a.path.length)
  const loaded = new Map<Leaf, KitCommand<Args>>()
  let target: Leaf | undefined
  const longest = matches[0]?.path.length
  for (const m of matches.filter((x) => x.path.length === longest)) {
    // Only the command being run may fail the run; `--help` lists a broken one instead.
    const cmd = wantsHelp ? await tryLoad(m) : await m.load()
    if (!cmd) continue
    if (target && target.source === 'builtin' && m.source === 'repo' && !cmd.override) {
      throw new KitError(
        `.kit/commands/${m.path.join('/')}.ts conflicts with built-in \`kit ${m.path.join(' ')}\``,
        'Rename it, or set `override: true` to replace the built-in',
        ExitCode.usage,
      )
    }
    if (!target || (m.source === 'repo' && cmd.override)) {
      if (target) loaded.delete(target)
      target = m
      loaded.set(m, cmd)
    }
  }

  // Passthrough commands take every token after their path as-is, help flags included, except a
  // leading -h/--help: that is kit's usage (help never executes). `kit gradle tasks --help` passes.
  const picked = target && loaded.get(target)
  if (target && picked?.passthrough) {
    const rest = argv.slice(target.path.length)
    if (rest[0] !== '-h' && rest[0] !== '--help') {
      const ctx = withBuiltin({ root, config, args: {}, positionals: [], rest, flags: computeFlags({}), log })
      await runCommand(picked, ctx, target.path)
      return process.exitCode === undefined ? 0 : Number(process.exitCode)
    }
  }

  if (!target || wantsHelp) {
    // Help or unknown: load repo leaves at this level so their descriptions show.
    const level = leaves.filter(
      (l) => l.source === 'repo' && startsWith(l.path, tokens.slice(0, l.path.length - 1)),
    )
    await Promise.all(
      level.map(async (l) => {
        const cmd = await tryLoad(l)
        if (cmd) loaded.set(l, cmd)
      }),
    )
    for (const l of level) {
      l.description = broken.has(l) ? `(broken: ${broken.get(l)})` : (loaded.get(l)?.description ?? '')
      l.override = loaded.get(l)?.override
    }
    reportBroken()
    if (!target) for (const l of level) loaded.delete(l)
  }

  if (!target && tokens.length) {
    // Find the first token that no command path continues with.
    let i = 0
    while (i < tokens.length && leaves.some((l) => same(l.path.slice(0, i + 1), tokens.slice(0, i + 1)))) i++
    const isGroup = i === tokens.length
    if (!isGroup) {
      const prefix = tokens.slice(0, i)
      const options = [...new Set(leaves.filter((l) => startsWith(l.path, prefix)).map((l) => l.path[i]!))]
      const guess = suggest(tokens[i]!, options)
      throw new KitError(
        `Unknown command "${tokens.slice(0, i + 1).join(' ')}".${guess ? ` Did you mean "${[...prefix, guess].join(' ')}"?` : ''}`,
        `Run \`kit ${prefix.length ? `${prefix.join(' ')} ` : ''}--help\` to list commands`,
        ExitCode.usage,
      )
    }
  }

  // A command that also has subcommands (`kit shots <target>` beside `kit shots export`): gunshi
  // reports the first positional of such a command as "Command not found". Run it from a tree
  // without its children; its own `--help` (no positional) keeps them so they are listed.
  const own = target
  const listsChildren = wantsHelp && own !== undefined && tokens.length === own.path.length
  const treeLeaves =
    own && !listsChildren
      ? leaves.filter((l) => !(l.path.length > own.path.length && startsWith(l.path, own.path)))
      : leaves
  const subCommands = buildTree(treeLeaves, loaded, rt)
  const entry: Command = {
    name: 'kit',
    description: config ? `kit · ${config.name}` : 'kit',
    run: () => {},
  }
  // A negative number (`-33.8`) before `--` is a value; gunshi would read it as short flags.
  const runArgv = picked ? rewriteNegatives(argv, { ...globalArgs, ...picked.args }) : argv
  await cli(runArgv, entry, {
    name: 'kit',
    version: pkg.version,
    description: 'One dev toolkit for every app',
    strict: true,
    subCommands,
    renderUsage: null,
    renderHeader: null,
    renderValidationErrors: null,
    plugins: [kitGlobals(pkg.version, renderUsage)],
  })
  return process.exitCode === undefined ? 0 : Number(process.exitCode)
}

installSignalHandlers()
try {
  process.exitCode = await main(process.argv.slice(2))
  await updateNotice(process.argv.slice(2))
} catch (e) {
  // --json promises exactly one document on stdout, failures included.
  const argv = process.argv.slice(2)
  const dashdash = argv.indexOf('--')
  if ((dashdash < 0 ? argv : argv.slice(0, dashdash)).includes('--json') && !jsonEmitted()) {
    emitJson({
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      ...(e instanceof KitError && e.hint ? { hint: e.hint } : {}),
      exitCode: e instanceof KitError ? e.exitCode : ExitCode.failed,
    })
  }
  if (e instanceof KitError) {
    log.error(e.message, e.hint)
    process.exitCode = e.exitCode
  } else {
    log.error(e instanceof Error ? e.message : String(e))
    if (process.env.DEBUG?.includes('kit') && e instanceof Error) log.dim(e.stack ?? '')
    else log.dim(`  ${pc.dim('re-run with DEBUG=kit for a stack trace')}`)
    process.exitCode = ExitCode.failed
  }
}
// After the catch: a command that throws because of the interrupt still exits 130.
if (interrupted()) process.exitCode = ExitCode.interrupted
await runCleanup()
