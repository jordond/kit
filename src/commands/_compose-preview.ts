import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { type KitContext, requireProject } from '../cli/command'
import { buildApp, buildPlan } from '../lib/app/build'
import { onCleanup } from '../lib/cleanup'
import {
  cachedGradle,
  compactTree,
  compareImages,
  defaultClassName,
  type Comparison,
  type ComponentTree,
  INDEX_FILE,
  type IndexEntry,
  issueText,
  lacksTooling,
  MIN_ANDROID_CLI,
  olderThan,
  parseCliOutput,
  pickPreviews,
  previewInitScript,
  type PreviewIndex,
  readIndex,
  type RenderEntry,
  renderStatus,
  requireReplaceable,
  sameFile,
  sourceClasses,
  usedGradleVersion,
} from '../lib/compose-preview'
import { ExitCode, KitError } from '../lib/errors'
import { changedFiles } from '../lib/git'
import { emitJson } from '../lib/log'
import { appAndroidModule, requireModule, type ResolvedModule, toolchainTaskDir } from '../lib/module'
import { runLines, runQuiet } from '../lib/proc'

type Ctx = Pick<KitContext, 'root' | 'config' | 'flags' | 'log' | 'rest' | 'callerCwd'>

export interface ComposePreviewOptions {
  list?: boolean
  changed?: boolean
  tree?: boolean
  image?: boolean
  out?: string
  compare?: string
}

/** Keep the renderer running between renders of a few previews; a full run would leave it holding memory. */
const DAEMON_MAX = 20

interface Project {
  /** The Gradle root `android preview` runs in. */
  cwd: string
  /** The app module's Gradle path. */
  module: string
  /** Arguments for Gradle, after `--`. */
  gradleArgs: string[]
}

type RenderCommand = (p: Project, fqns: string[], dir: string, fresh?: boolean) => string[]

async function requireAndroidCli(): Promise<void> {
  const install = 'https://developer.android.com/tools/agents/android-cli'
  if (!Bun.which('android', { PATH: process.env.PATH ?? '' })) {
    throw new KitError(
      'The Android CLI (`android`) is not on PATH',
      `Install it: ${install}`,
      ExitCode.precondition,
    )
  }
  const { output } = await runQuiet(['android', '--version'])
  const version = /\b\d+\.\d+\.\d+\b/.exec(output)?.[0]
  if (!version) {
    throw new KitError(
      'The `android` on PATH is not the Android CLI',
      `It printed no version; install the CLI: ${install}`,
      ExitCode.precondition,
    )
  }
  if (olderThan(version, MIN_ANDROID_CLI)) {
    throw new KitError(
      `Android CLI ${version} is too old: kit preview needs ${MIN_ANDROID_CLI}`,
      'Run `android update`',
      ExitCode.precondition,
    )
  }
}

/**
 * The Gradle project of a Kotlin toolchain app. The toolchain packages the APK with a Gradle project
 * it generates, which `android preview` can read: kit copies that project's scripts to a directory of
 * its own and adds what they lack, a `gradlew` (the distribution the toolchain just ran) and the
 * modules' class jars, which must be inside the workspace for their previews to be listed.
 */
export function toolchainProject(toolchainDir: string, module: ResolvedModule): Project {
  const from = join(toolchainTaskDir(toolchainDir, module, 'buildAndroidDebug'), 'gradle-project')
  const version = usedGradleVersion(from)
  if (!existsSync(join(from, 'settings.gradle.kts')) || !version) {
    throw new KitError(
      `The Kotlin toolchain left no Gradle project in ${from}`,
      'kit preview reads the one the toolchain packages the APK with; this toolchain version may not write it',
    )
  }
  const gradle = cachedGradle(version)
  if (!gradle) {
    throw new KitError(
      `Gradle ${version}, which the Kotlin toolchain ran, is not in the Gradle user home`,
      'Check GRADLE_USER_HOME: kit looks in its wrapper/dists directory',
      ExitCode.precondition,
    )
  }
  const cwd = join(toolchainDir, 'build', 'kit-preview', 'gradle')
  const classes = join(cwd, 'classes')
  rmSync(classes, { recursive: true, force: true })
  mkdirSync(classes, { recursive: true })
  for (const f of ['settings.gradle.kts', 'build.gradle.kts', 'local.properties']) {
    if (existsSync(join(from, f))) copyFileSync(join(from, f), join(cwd, f))
  }
  writeFileSync(join(cwd, 'gradlew'), `#!/bin/sh\nexec '${gradle.replaceAll("'", "'\\''")}' "$@"\n`)
  chmodSync(join(cwd, 'gradlew'), 0o755)
  const tasks = join(toolchainDir, 'build', 'tasks')
  const jars: string[] = []
  for (const task of readdirSync(tasks)
    .filter((d) => d.endsWith('_jarAndroidDebug'))
    .sort()) {
    for (const jar of readdirSync(join(tasks, task)).filter((f) => f.endsWith('.jar'))) {
      const to = join(classes, `${task}-${jar}`)
      copyFileSync(join(tasks, task, jar), to)
      jars.push(to)
    }
  }
  return {
    cwd,
    // The generated project names a module by its path from the toolchain root, not by its basename.
    module: modulePath(readFileSync(join(cwd, 'settings.gradle.kts'), 'utf8')) ?? `:${module.name}`,
    gradleArgs: [`-Pkit.preview.classes=${jars.join(':')}`],
  }
}

/** `"targets":[":mobile:android"]` in the generated settings script. */
const modulePath = (settings: string): string | undefined => /"targets":\["(:[^"]+)"/.exec(settings)?.[1]

async function android(ctx: Ctx, cmd: string[], cwd: string) {
  // The document is on stdout with the build's own lines before it, so nothing streams but progress.
  const { output } = await runLines(cmd, {
    cwd,
    onLine: ctx.flags.verbose ? (line) => process.stderr.write(`${line}\n`) : undefined,
  })
  const parsed = parseCliOutput(output)
  if (!parsed) {
    throw new KitError(
      `${cmd.slice(0, 3).join(' ')} printed no result`,
      output.trim().slice(-2000) || undefined,
    )
  }
  const { doc, text } = parsed
  // A failed build still prints an empty list: only `globalError` tells it from an app with no previews.
  if (doc.globalError)
    throw new KitError(`${cmd.slice(0, 3).join(' ')}: ${doc.globalError}`, text || undefined)
  return doc
}

/** `kit preview <gradle or kotlin target>`: render its Compose previews, or list or compare them. */
export async function runComposePreview(
  ctx: Ctx,
  name: string,
  filters: string[],
  opts: ComposePreviewOptions,
): Promise<void> {
  const { root, config } = requireProject(ctx)
  const module = appAndroidModule(root, config)
  const toolchain = module.kind === 'toolchain'
  const native = resolve(root, (toolchain ? config.toolchain?.root : config.gradle?.root) ?? '.')
  const out = opts.out ? resolve(ctx.callerCwd, opts.out) : join(native, 'build', 'kit-preview', 'images')
  const base = opts.compare ? resolve(ctx.callerCwd, opts.compare) : undefined
  const show = (p: string) => relative(ctx.callerCwd, p) || '.'
  const image = opts.image !== false

  if (!image && !opts.tree) {
    throw new KitError('--no-image leaves nothing to write', 'Add --tree', ExitCode.usage)
  }
  if (base && !image)
    throw new KitError('--compare compares images: drop --no-image', undefined, ExitCode.usage)
  if (base === out) {
    throw new KitError(
      '--compare names the directory this run writes to',
      'Render the version to compare against with --out <dir>, then --compare <dir>',
      ExitCode.usage,
    )
  }
  const before = base ? readIndex(base) : undefined
  if (base && !before) {
    throw new KitError(
      `${show(base)} is not a kit preview output (no ${INDEX_FILE})`,
      `Make one with kit preview ${name} --out ${show(base)}`,
      ExitCode.usage,
    )
  }
  if (!opts.list) requireReplaceable(out, ctx.callerCwd)

  const gradleArgs = ['--init-script', previewInitScript(), ...ctx.rest]
  const listCmd = (p: Project) => [
    'android',
    'preview',
    'list',
    p.module,
    '--all',
    '--format=json',
    '--',
    ...p.gradleArgs,
    ...gradleArgs,
  ]
  const renderCmd: RenderCommand = (p, fqns, dir, fresh = false) => [
    ...['android', 'preview', 'render', p.module, '--format=json', '-o', dir],
    ...(opts.tree ? ['--component-tree'] : []),
    ...(image ? [] : ['--no-image']),
    ...(!fresh && fqns.length <= DAEMON_MAX && !ctx.flags.ci ? ['--daemon'] : []),
    ...fqns.map((f) => `--fqn=${f}`),
    ...['--', ...p.gradleArgs, ...gradleArgs],
  ]

  if (ctx.flags.dryRun) {
    const p: Project = {
      cwd: toolchain ? join(native, 'build', 'kit-preview', 'gradle') : native,
      module: module.name,
      gradleArgs: [],
    }
    const plan = [
      ...(toolchain ? [{ cmd: buildPlan(root, config, 'android').cmd, cwd: native }] : []),
      { cmd: listCmd(p), cwd: p.cwd },
      ...(opts.list ? [] : [{ cmd: renderCmd(p, ['<each chosen preview>'], out), cwd: p.cwd }]),
    ].map((c) => ({ cmd: c.cmd, cwd: relative(root, c.cwd) || '.' }))
    if (ctx.flags.json) emitJson({ dryRun: true, plan })
    else for (const c of plan) ctx.log.step(`${name}  ${c.cwd} $ ${c.cmd.join(' ')}`)
    return
  }

  await requireAndroidCli()
  requireModule(root, config, module)
  let project: Project = { cwd: native, module: module.name, gradleArgs: [] }
  if (toolchain) {
    await buildApp({ root, config, log: ctx.log }, 'android')
    project = toolchainProject(native, module)
  }

  ctx.log.step(`${name}: compiling and listing previews`)
  const all = [
    ...new Set((await android(ctx, listCmd(project), project.cwd)).previews?.map((p) => p.methodFqn)),
  ].sort()
  const chosen = await choose(ctx, root, all, filters, opts.changed === true)
  if (opts.list) {
    if (ctx.flags.json) emitJson({ target: name, previews: chosen })
    else if (chosen.length) process.stdout.write(`${chosen.join('\n')}\n`)
    return
  }
  if (!chosen.length) {
    if (opts.changed && !filters.length) {
      rmSync(out, { recursive: true, force: true })
      if (ctx.flags.json) emitJson({ ok: true, target: name, out, results: [] })
      else ctx.log.success('no changed file has a preview')
      return
    }
    throw new KitError(
      all.length
        ? `No preview of "${name}" matches ${filters.join(', ')}`
        : `"${name}" has no @Preview functions`,
      all.length ? `kit preview ${name} --list names all ${all.length}` : undefined,
      ExitCode.usage,
    )
  }

  ctx.log.step(`${name}: rendering ${chosen.length} preview function${chosen.length === 1 ? '' : 's'}`)
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  const rendered = (await android(ctx, renderCmd(project, chosen, out), project.cwd)).results ?? []
  const index: PreviewIndex = { results: rendered.map((r) => toEntry(r, out, image)) }
  writeFileSync(join(out, INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`)

  let comparison: (Comparison & { unstable: string[] }) | undefined
  if (base && before) {
    const diff = compareImages({ dir: base, index: before }, { dir: out, index }, chosen.length < all.length)
    const unstable = await findUnstable(ctx, project, renderCmd, out, index, diff.changed)
    comparison = { ...diff, changed: diff.changed.filter((p) => !unstable.includes(p)), unstable }
  }

  const failed = index.results.filter((r) => r.status === 'failed')
  const ok = failed.length === 0 && rendered.length > 0
  if (!ok) process.exitCode = ExitCode.failed
  if (ctx.flags.json) {
    emitJson({ ok, target: name, out, results: index.results, ...(comparison ? { comparison } : {}) })
  } else {
    // With --compare the changes are the result; otherwise every file is.
    const paths = comparison
      ? [...comparison.changed, ...comparison.added]
      : index.results.flatMap((r) => [r.image, r.tree].filter((p) => p !== undefined))
    for (const p of paths) process.stdout.write(`${show(join(out, p))}\n`)
  }
  for (const r of index.results) {
    if (r.status === 'warning') ctx.log.warn(`${r.id}: ${r.issue}`)
    if (r.status === 'failed') ctx.log.error(`${r.id}: ${r.issue}`)
  }
  if (rendered.some(lacksTooling)) {
    ctx.log.error(
      'The app has no Compose ui-tooling, so nothing was drawn',
      toolchain ? `Add \`- $compose.uiTooling\` to the dependencies of ${module.dir}/module.yaml` : undefined,
    )
  }
  if (comparison) {
    const { changed, added, removed, unstable } = comparison
    ctx.log.info(`${changed.length} changed, ${added.length} added, ${removed.length} removed`)
    for (const p of removed) ctx.log.dim(`  removed ${p}`)
    if (unstable.length) {
      ctx.log.dim(`  ${unstable.length} left out: they draw differently each time (an animation, the clock)`)
    }
  }
  const counts = `${index.results.length - failed.length} of ${index.results.length} rendered in ${show(out)}`
  if (ok) ctx.log.success(counts)
  else ctx.log.error(counts)
}

async function choose(
  ctx: Ctx,
  root: string,
  all: string[],
  filters: string[],
  changed: boolean,
): Promise<string[]> {
  if (!filters.length && !changed) return all
  // A bare file name (`HistoryScreen.kt`) need not be a path from here: it names the class instead.
  const bare = (f: string) => !f.includes('/') && !existsSync(resolve(ctx.callerCwd, f))
  const files = filters.filter((f) => f.endsWith('.kt') && !bare(f))
  for (const f of files) {
    if (!existsSync(resolve(ctx.callerCwd, f)))
      throw new KitError(`${f} does not exist`, undefined, ExitCode.usage)
  }
  const names = filters.flatMap((f) =>
    !f.endsWith('.kt') ? [f] : bare(f) ? [`.${defaultClassName(f)}.`] : [],
  )
  const named = filters.length ? pickPreviews(all, names, sourceClasses(files, ctx.callerCwd)) : all
  if (!changed) return named
  const diff = await changedFiles(root)
  if (!diff) {
    throw new KitError(
      '--changed found no base branch to compare with',
      'Fetch the default branch',
      ExitCode.precondition,
    )
  }
  return pickPreviews(named, [], sourceClasses(diff.files, root))
}

function toEntry(r: RenderEntry, out: string, image: boolean): IndexEntry {
  const status = renderStatus(r)
  const entry: IndexEntry = { id: r.previewId, preview: r.methodFqn, status }
  if (image && r.imagePath && existsSync(r.imagePath)) entry.image = relative(out, r.imagePath)
  if (r.componentTreePath && existsSync(r.componentTreePath)) {
    const text = compactTree(JSON.parse(readFileSync(r.componentTreePath, 'utf8')) as ComponentTree)
    const path = r.componentTreePath.replace(/\.json$/, '.txt')
    writeFileSync(path, text)
    rmSync(r.componentTreePath)
    entry.tree = relative(out, path)
  }
  if (status !== 'ok') entry.issue = issueText(r)
  return entry
}

/**
 * Which `changed` images differ between two renders of the same code, so say nothing about the change.
 * The second render is in a fresh process: a value taken from an identity hash code stays the same for
 * as long as the renderer runs, and differs in the next one.
 */
async function findUnstable(
  ctx: Ctx,
  project: Project,
  renderCmd: RenderCommand,
  out: string,
  index: PreviewIndex,
  changed: string[],
): Promise<string[]> {
  if (!changed.length) return []
  const again = [
    ...new Set(index.results.filter((r) => r.image && changed.includes(r.image)).map((r) => r.preview)),
  ]
  ctx.log.step(`rendering ${again.length} changed again, to leave out what never draws the same twice`)
  const dir = mkdtempSync(join(tmpdir(), 'kit-preview-'))
  const clean = () => rmSync(dir, { recursive: true, force: true })
  const off = onCleanup(clean)
  try {
    await android(ctx, renderCmd(project, again, dir, true), project.cwd)
    return changed.filter((p) => !sameFile(join(out, p), join(dir, p)))
  } finally {
    off()
    clean()
  }
}
