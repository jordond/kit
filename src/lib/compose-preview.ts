import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { ExitCode, KitError } from './errors'
import { kitDir } from './fastlane'

/**
 * Compose `@Preview` functions rendered to PNG by the Android CLI (`android preview`), with no
 * device: what it needs from the build, and what kit makes of its output. `runComposePreview` in
 * commands/_compose-preview.ts does the running.
 */

/** The oldest Android CLI kit was verified with; its JSON is undocumented, so older ones are refused. */
export const MIN_ANDROID_CLI = '1.1.17205650'

/** kit's init script, shipped in the package under `gradle/init/`. */
export const previewInitScript = (): string => join(kitDir(), 'gradle', 'init', 'kit-preview.init.gradle')

/** Marks a directory as kit's to replace, and indexes it for `--compare`. */
export const INDEX_FILE = 'kit-preview.json'

/** Whether version `a` is older than `b`, dotted numbers. */
export function olderThan(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number)) as [number[], number[]]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d !== 0) return d < 0
  }
  return false
}

// ---- the CLI's JSON ---------------------------------------------------------------------------

export interface PreviewEntry {
  methodFqn: string
}

export interface PreviewIssue {
  severity?: string
  message?: string
  missingClasses?: string[]
}

export interface RenderEntry {
  previewId: string
  methodFqn: string
  imagePath?: string
  componentTreePath?: string
  issues?: PreviewIssue[]
}

interface CliDocument {
  success: boolean
  globalError?: string
  previews?: PreviewEntry[]
  results?: RenderEntry[]
}

/**
 * The JSON document at the end of the CLI's output, and the text before it: the build log's path and,
 * when the build failed, Gradle's "What went wrong". Undefined when there is no document.
 */
export function parseCliOutput(output: string): { doc: CliDocument; text: string } | undefined {
  const start = output.search(/^\{\s*$/m)
  if (start < 0) return undefined
  try {
    const doc = JSON.parse(output.slice(start, output.lastIndexOf('}') + 1)) as CliDocument
    return { doc, text: output.slice(0, start).trim() }
  } catch {
    return undefined
  }
}

// ---- choosing previews ------------------------------------------------------------------------

/**
 * The class name the Kotlin compiler gives a file without `@file:JvmName`: `Home.android.kt` is
 * `Home_androidKt`. Only ASCII digits are kept, as in the compiler.
 */
export function defaultClassName(path: string): string {
  const stem = path.replace(/^.*\//, '').replace(/\.kt$/, '')
  const name = stem.replace(/[^\p{L}0-9]/gu, '_')
  return `${/^\d/.test(name) ? '_' : ''}${name.charAt(0).toUpperCase()}${name.slice(1)}Kt`
}

/** The JVM class a Kotlin file's top-level functions compile to; undefined without a package. */
export function fileClass(path: string, source: string): string | undefined {
  const pkg = /^\s*package\s+([\w.`]+)/m.exec(source)?.[1]?.replaceAll('`', '')
  if (!pkg) return undefined
  const named = /@file:(?:JvmName\s*\(\s*"(\w+)"|\[[^\]]*JvmName\s*\(\s*"(\w+)")/.exec(source)
  return `${pkg}.${named?.[1] ?? named?.[2] ?? defaultClassName(path)}`
}

const classOf = (fqn: string): string => fqn.slice(0, fqn.lastIndexOf('.'))

/** Preview functions matching any of `names` (case-insensitive substring) or in any of `classes`. */
export function pickPreviews(fqns: string[], names: string[], classes: Set<string>): string[] {
  const wanted = names.map((n) => n.toLowerCase())
  return fqns.filter((f) => classes.has(classOf(f)) || wanted.some((w) => f.toLowerCase().includes(w)))
}

/** Classes of the `.kt` files in `paths` (relative to `cwd`); a file that is gone is left out. */
export function sourceClasses(paths: string[], cwd: string): Set<string> {
  const out = new Set<string>()
  for (const p of paths) {
    const abs = isAbsolute(p) ? p : resolve(cwd, p)
    if (!p.endsWith('.kt') || !existsSync(abs)) continue
    const cls = fileClass(p, readFileSync(abs, 'utf8'))
    if (cls) out.add(cls)
  }
  return out
}

// ---- results ----------------------------------------------------------------------------------

export type RenderStatus = 'ok' | 'warning' | 'failed'

/**
 * An Android framework class the renderer does not have, `android/view/inputmethod/…`: a focused
 * text field asks for one. The app is not at fault and the image is drawn, so it is not a failure.
 */
const isRendererGap = (i: PreviewIssue): boolean =>
  /^(?:java\.lang\.NoClassDefFoundError: )?android\/[\w/$]+$/.test(i.message?.trim() ?? '')

export const lacksTooling = (r: RenderEntry): boolean =>
  (r.issues ?? []).some((i) => i.missingClasses?.some((c) => c.endsWith('.ComposeViewAdapter')))

export function renderStatus(r: RenderEntry): RenderStatus {
  const errors = (r.issues ?? []).filter((i) => i.severity === 'ERROR')
  if (errors.some((i) => !isRendererGap(i))) return 'failed'
  return r.issues?.length ? 'warning' : 'ok'
}

/** One line saying what went wrong: the messages, or the classes the renderer could not find. */
export function issueText(r: RenderEntry): string {
  const said = (r.issues ?? []).map((i) => {
    const missing = i.missingClasses?.length ? `missing ${i.missingClasses.join(', ')}` : ''
    const message = i.message && i.message !== 'Unknown error' ? i.message.trim().split('\n')[0]! : ''
    return [message, missing].filter(Boolean).join('; ') || 'unknown error'
  })
  return [...new Set(said)].join('; ')
}

export interface IndexEntry {
  id: string
  preview: string
  status: RenderStatus
  /** Relative to the output directory. */
  image?: string
  tree?: string
  issue?: string
}

export interface PreviewIndex {
  results: IndexEntry[]
}

/** The index of a directory kit rendered into; undefined when it is not one. */
export function readIndex(dir: string): PreviewIndex | undefined {
  try {
    const index = JSON.parse(readFileSync(join(dir, INDEX_FILE), 'utf8')) as PreviewIndex
    return Array.isArray(index.results) ? index : undefined
  } catch {
    return undefined
  }
}

export interface Comparison {
  changed: string[]
  added: string[]
  removed: string[]
}

/**
 * Images of `after` against `before`, by relative path. The renderer writes the same bytes for the
 * same pixels. With `partial` (only some previews were rendered) an image of a preview that was
 * not rendered is not reported as removed.
 */
export function compareImages(
  before: { dir: string; index: PreviewIndex },
  after: { dir: string; index: PreviewIndex },
  partial: boolean,
): Comparison {
  const images = (i: PreviewIndex) =>
    new Map(i.results.flatMap((r) => (r.image ? [[r.image, r.preview]] : [])))
  const old = images(before.index)
  const now = images(after.index)
  const rendered = new Set(now.values())
  const out: Comparison = { changed: [], added: [], removed: [] }
  for (const path of now.keys()) {
    if (!old.has(path)) out.added.push(path)
    else if (!sameFile(join(before.dir, path), join(after.dir, path))) out.changed.push(path)
  }
  for (const [path, preview] of old) {
    if (!now.has(path) && (!partial || rendered.has(preview))) out.removed.push(path)
  }
  return out
}

export function sameFile(a: string, b: string): boolean {
  return existsSync(a) && existsSync(b) && readFileSync(a).equals(readFileSync(b))
}

// ---- the tree ---------------------------------------------------------------------------------

interface Box {
  left: number
  top: number
  width: number
  height: number
}

interface TreeNode {
  name: string
  bounds: Box
  sourceLocation?: { fileName?: string; lineNumber?: number }
  semantics?: Record<string, unknown>
  children?: TreeNode[]
}

export interface ComponentTree {
  width: number
  height: number
  densityDpi: number
  components: TreeNode[]
}

/** Semantics that say how the tree is built, not what is on screen. */
const PLUMBING = new Set([
  'mergingSemantics',
  'isViewGroup',
  'importantForAccessibility',
  'accessibilityClassName',
])

/**
 * The component tree as text for an agent: one line per node that carries semantics (text, a role, an
 * action, a test tag), indented under the nearest such ancestor, with its position and size in dp and
 * the source line that calls it. The CLI's own JSON is several hundred kilobytes a screen, nearly all
 * of it layout wrappers.
 */
export function compactTree(tree: ComponentTree): string {
  const scale = tree.densityDpi / 160
  const dp = (px: number) => Math.round(px / scale)
  const lines = [`${dp(tree.width)}x${dp(tree.height)} dp`]
  const walk = (node: TreeNode, depth: number, above: string) => {
    const said = Object.entries(node.semantics ?? {})
      .filter(([k]) => !PLUMBING.has(k))
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
      .join(' ')
    const b = node.bounds
    const what = `${said} @${dp(b.left)},${dp(b.top)} ${dp(b.width)}x${dp(b.height)}`
    // A clickable wrapper repeats its parent's semantics on the same box: one line is enough.
    const keep = said !== '' && what !== above
    if (keep) {
      const { fileName, lineNumber } = node.sourceLocation ?? {}
      lines.push(`${'  '.repeat(depth)}${node.name} ${what}${fileName ? ` ${fileName}:${lineNumber}` : ''}`)
    }
    for (const c of node.children ?? []) walk(c, keep ? depth + 1 : depth, keep ? what : above)
  }
  for (const c of tree.components) walk(c, 0, '')
  return `${lines.join('\n')}\n`
}

// ---- the Kotlin toolchain's Gradle project ----------------------------------------------------

/** The Gradle distribution the wrapper cache holds for `version`; undefined when it is not there. */
export function cachedGradle(version: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dists = join(env.GRADLE_USER_HOME || join(homedir(), '.gradle'), 'wrapper', 'dists')
  for (const type of ['bin', 'all']) {
    const dir = join(dists, `gradle-${version}-${type}`)
    if (!existsSync(dir)) continue
    for (const hash of readdirSync(dir)) {
      const bin = join(dir, hash, `gradle-${version}`, 'bin', 'gradle')
      if (existsSync(bin)) return bin
    }
  }
  return undefined
}

/** The newest Gradle version that has run in `project`: Gradle names a dir of `.gradle/` after it. */
export function usedGradleVersion(project: string): string | undefined {
  const dir = join(project, '.gradle')
  if (!existsSync(dir)) return undefined
  return readdirSync(dir)
    .filter((d) => /^\d+(\.\d+)+$/.test(d))
    .sort((a, b) => (olderThan(a, b) ? -1 : 1))
    .at(-1)
}

/** `dir` must be new, empty or a directory kit rendered into before: kit empties it. */
export function requireReplaceable(dir: string, cwd: string): void {
  if (!existsSync(dir) || readIndex(dir) || readdirSync(dir).length === 0) return
  throw new KitError(
    `${relative(cwd, dir) || '.'} holds files kit preview did not write`,
    'kit empties the output directory first: give --out a new or empty one',
    ExitCode.usage,
  )
}
