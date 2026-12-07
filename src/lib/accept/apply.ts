import { createHash } from 'node:crypto'
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { ExitCode, KitError } from '../errors'
import { runOrThrow } from '../proc'
import { type StagedFile, parseNameStatus } from './comment'
import { git } from './checkout'
import { ghEnv } from './token'

/**
 * Staging: take the files of a downloaded CI artifact and put them, as a staged change, under one
 * directory of a checkout. Everything from the artifact is untrusted: only regular files with a safe
 * path are copied, and the destination may not leave the directory through a symlink.
 */

export const MAX_FILES = 2000
export const MAX_FILE_BYTES = 5 * 1024 * 1024
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024
export const DEFAULT_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._/-]*$'

const refuse = (message: string, hint?: string): KitError => new KitError(message, hint, ExitCode.failed)

/** A segment git treats specially: `.git`, `.gitattributes`, `.gitmodules` and NTFS's `git~1`. */
const gitSegment = (seg: string): boolean => {
  const s = seg.toLowerCase().replace(/[. ]+$/, '')
  return s === '.git' || s === '.gitattributes' || s === '.gitmodules' || /^git~\d+$/.test(s)
}

/** Whether `path` (an artifact-relative path) is safe to copy. Returns the reason it is not. */
export function pathProblem(path: string, pattern: RegExp): string | undefined {
  if (path === '' || path.includes('\0')) return 'is empty'
  if (path.startsWith('/') || path.includes('\\')) return 'is absolute or has a backslash'
  const segments = path.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return 'has an empty, . or .. segment'
  if (segments.some(gitSegment)) return 'has a .git segment'
  if (!pattern.test(path)) return `does not match pattern ${pattern.source}`
  return undefined
}

/** Validate the repo-relative `dir` as written: no absolute path, `..`, `.git*` or `.github`. Returns it without a trailing slash. */
export function validateDirName(dir: string): string {
  const clean = dir.replace(/\/+$/, '')
  const bad = (why: string): KitError =>
    refuse(`dir ${JSON.stringify(dir)} ${why}`, 'Use a repo-relative directory')
  if (clean === '' || clean.includes('\0')) throw bad('is empty')
  if (clean.startsWith('/') || /^[A-Za-z]:/.test(clean) || clean.includes('\\'))
    throw bad('is not repo-relative')
  const segments = clean.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) throw bad('has an empty, . or .. segment')
  if (segments.some(gitSegment)) throw bad('has a .git segment')
  if (clean.toLowerCase().startsWith('.github')) throw bad('is under .github')
  return clean
}

/**
 * Throw when any existing component of `rel` under `root` is a symlink, or an existing parent is not
 * a directory. A component that does not exist yet is fine: it is created as a plain directory.
 */
export function assertNoSymlinks(root: string, rel: string): void {
  let current = root
  for (const seg of rel.split('/')) {
    current = join(current, seg)
    let st
    try {
      st = lstatSync(current)
    } catch {
      return
    }
    if (st.isSymbolicLink())
      throw refuse(`${rel} passes through a symlink at ${current.slice(root.length + 1)}`)
  }
}

/** Validate `dir` against the checkout at `root`; returns the clean name. */
export function validateDir(root: string, dir: string): string {
  const clean = validateDirName(dir)
  assertNoSymlinks(root, clean)
  const real = realpathSync(root)
  const target = join(real, clean)
  if (target !== real && !target.startsWith(real + sep))
    throw refuse(`dir ${JSON.stringify(dir)} leaves the checkout`)
  return clean
}

export interface ArtifactFile {
  /** Artifact-relative, `/`-separated. */
  path: string
  abs: string
  size: number
}

/** Walk a downloaded artifact; throws on anything that is not a safe regular file, or a limit. */
export function listArtifact(root: string, pattern: RegExp): ArtifactFile[] {
  const files: ArtifactFile[] = []
  let total = 0
  const walk = (abs: string, rel: string): void => {
    for (const entry of readdirSync(abs).sort()) {
      const childAbs = join(abs, entry)
      const childRel = rel === '' ? entry : `${rel}/${entry}`
      const st = lstatSync(childAbs)
      if (st.isDirectory()) {
        walk(childAbs, childRel)
        continue
      }
      if (!st.isFile()) throw refuse(`artifact entry ${JSON.stringify(childRel)} is not a regular file`)
      const problem = pathProblem(childRel, pattern)
      if (problem) throw refuse(`artifact path ${JSON.stringify(childRel)} ${problem}`)
      if (st.size > MAX_FILE_BYTES)
        throw refuse(`artifact file ${childRel} is over ${MAX_FILE_BYTES / 1024 / 1024} MiB`)
      total += st.size
      if (total > MAX_TOTAL_BYTES)
        throw refuse(`artifact is over ${MAX_TOTAL_BYTES / 1024 / 1024} MiB in total`)
      files.push({ path: childRel, abs: childAbs, size: st.size })
      if (files.length > MAX_FILES) throw refuse(`artifact has more than ${MAX_FILES} files`)
    }
  }
  walk(root, '')
  if (files.length === 0) throw refuse('the artifact holds no files')
  return files
}

/** sha256 over the sorted (path, file sha256) of an artifact: what the comment's approval is bound to. */
export function digestArtifact(files: readonly ArtifactFile[]): string {
  const lines = files
    .map((f) => `${f.path}\0${createHash('sha256').update(readFileSync(f.abs)).digest('hex')}`)
    .sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

export interface StageOptions {
  /** The checkout. */
  checkout: string
  /** The downloaded artifact's root. */
  artifact: string
  dir: string
  replace: boolean
  pattern: string
}

/** Copy the artifact into `dir` of the checkout and stage it; returns the staged name-status list. */
export async function stageArtifact(opts: StageOptions): Promise<{ files: StagedFile[]; digest: string }> {
  let pattern: RegExp
  try {
    pattern = new RegExp(opts.pattern)
  } catch {
    throw new KitError(`--pattern is not a regular expression: ${opts.pattern}`, undefined, ExitCode.usage)
  }
  const files = listArtifact(opts.artifact, pattern)
  const dir = validateDir(opts.checkout, opts.dir)
  const inCheckout = { cwd: opts.checkout }
  if (opts.replace) await git(['rm', '-r', '-q', '--ignore-unmatch', '--', dir], inCheckout)
  for (const f of files) {
    const rel = `${dir}/${f.path}`
    // Before anything is created: a tracked symlink inside `dir` must not carry the copy out of the checkout.
    assertNoSymlinks(opts.checkout, rel)
    const dest = join(opts.checkout, rel)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(f.abs, dest)
  }
  await git(['add', '-A', '--', dir], inCheckout)
  const out = await git(['diff', '--cached', '--name-status', '-z', '--no-renames'], inCheckout)
  const staged = parseNameStatus(out)
  const stray = staged.find((s) => !s.path.startsWith(`${dir}/`))
  if (stray) throw refuse(`staged ${JSON.stringify(stray.path)} outside ${dir}`)
  return { files: staged, digest: digestArtifact(files) }
}

/** `gh run download <run> --name <artifact> --dir <dest>`. */
export async function downloadArtifact(run: string, artifact: string, dest: string): Promise<void> {
  try {
    await runOrThrow(['gh', 'run', 'download', run, `--name=${artifact}`, `--dir=${dest}`], {
      separate: true,
      env: ghEnv(),
    })
  } catch {
    throw refuse(`could not download artifact ${artifact} of run ${run}`, 'It may have expired')
  }
}
