/**
 * The sticky PR comment of `kit accept`: markers, bodies and the tick-box transitions. Pure: no I/O.
 *
 * The comment is the only state. Anyone with write access can edit it, so `kit accept apply` trusts
 * nothing in it but the box and re-verifies the run and the head sha against GitHub.
 */

/** The most file rows a comment lists; the rest are counted. */
export const MAX_ROWS = 60

/** Ends the box line (ticked, unticked or in progress) so a transition finds it whatever its state. */
export const BOX_TAG = '<!-- kit-accept-box -->'
const FAILED_TAG = '<!-- kit-accept-failed -->'

/** Identifies the comment of one `name`; the apply job's `if` looks for it. */
export const nameMarker = (name: string): string => `<!-- kit-accept:${name} -->`

/** The run and head sha the comment shows. */
export interface RunMarker {
  sha: string
  run: string
  /** The Actions artifact id the comment showed. */
  artifact: string
  /** sha256 over the sorted (path, file sha256) of the artifact the comment showed. */
  digest: string
}

export const runMarker = (m: RunMarker): string =>
  `<!-- kit-accept-run ${m.sha} ${m.run} ${m.artifact} ${m.digest} -->`

export function parseRunMarker(body: string): RunMarker | undefined {
  const m = /<!-- kit-accept-run ([0-9a-f]{40}) (\d+) (\d+) ([0-9a-f]{64}) -->/.exec(body)
  return m ? { sha: m[1]!, run: m[2]!, artifact: m[3]!, digest: m[4]! } : undefined
}

export const sameMarker = (a: RunMarker, b: RunMarker): boolean =>
  a.sha === b.sha && a.run === b.run && a.artifact === b.artifact && a.digest === b.digest

export const boxLine = (title: string, ticked = false): string =>
  `- [${ticked ? 'x' : ' '}] **Accept ${title}** (commits it to this branch) ${BOX_TAG}`

export type Status = 'A' | 'M' | 'D'
export interface StagedFile {
  status: Status
  path: string
}

/** Parse `git diff --cached --name-status -z --no-renames`. */
export function parseNameStatus(out: string): StagedFile[] {
  const parts = out.split('\0').filter((p) => p !== '')
  const files: StagedFile[] = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i]!.charAt(0)
    files.push({ status: status === 'A' || status === 'D' ? status : 'M', path: parts[i + 1]! })
  }
  return files
}

/** A path in a comment: anything outside [A-Za-z0-9 ._/+-] becomes `?`, so it cannot close the code fence or inject markup. */
export const sanitizePath = (path: string): string => path.replace(/[^A-Za-z0-9 ._/+-]/g, '?')

export function fileRows(files: readonly StagedFile[]): string {
  const rows = files.slice(0, MAX_ROWS).map((f) => `${f.status} ${sanitizePath(f.path)}`)
  if (files.length > MAX_ROWS) rows.push(`... and ${files.length - MAX_ROWS} more`)
  return ['```', ...rows, '```'].join('\n')
}

export interface BodyInput {
  name: string
  title: string
  sha: string
  run: string
  artifact: string
  digest: string
  runUrl: string
}

const head = (i: BodyInput): string[] => [nameMarker(i.name), runMarker(i)]
const short = (sha: string): string => sha.slice(0, 7)

/** CI regenerated files this branch lacks: the files and the box. */
export function staleBody(i: BodyInput & { files: readonly StagedFile[] }): string {
  return [
    ...head(i),
    `### ${i.title} is out of date`,
    '',
    `[CI run ${i.run}](${i.runUrl}) regenerated ${i.files.length} file${i.files.length === 1 ? '' : 's'} that differ from this branch at \`${short(i.sha)}\`:`,
    '',
    fileRows(i.files),
    '',
    boxLine(i.title),
    '',
  ].join('\n')
}

/** A passing run after a stale one: nothing left to accept. */
export function currentBody(i: Pick<BodyInput, 'name' | 'title'>): string {
  return [nameMarker(i.name), `### ${i.title} is up to date`, '', 'Nothing to accept.', ''].join('\n')
}

/** The run's output equals this branch, so the difference only shows against the merged base. */
export function mergedOnlyBody(i: BodyInput): string {
  return [
    ...head(i),
    `### ${i.title} differs only when merged with the base`,
    '',
    `[CI run ${i.run}](${i.runUrl}) regenerated files that already match this branch at \`${short(i.sha)}\`, so there is nothing to commit here. Merge or rebase the base branch and CI will run again.`,
    '',
  ].join('\n')
}

const lines = (body: string): string[] => body.split('\n')
const boxIndex = (ls: readonly string[]): number => ls.findIndex((l) => l.includes(BOX_TAG))

/** Whether the box line is ticked. */
export const isTicked = (body: string, title: string): boolean =>
  lines(body).some((l) => l.startsWith(`- [x] **Accept ${title}**`) && l.includes(BOX_TAG))

/** ticked -> in progress, with a link to the run that is committing. */
export function markInProgress(body: string, title: string, runUrl: string): string {
  const ls = lines(body).filter((l) => !l.includes(FAILED_TAG))
  const at = boxIndex(ls)
  if (at < 0) return body
  ls[at] = `Accepting **${title}** ([run](${runUrl})) ${BOX_TAG}`
  return ls.join('\n')
}

/** One short line for a comment: no markup, no newlines, at most 160 characters. */
export const sanitizeReason = (reason: string): string =>
  (reason.split('\n')[0] ?? '').replace(/[^A-Za-z0-9 ._/+:,#'()-]/g, '?').slice(0, 160)

/** in progress -> unticked, with a link to the failed run. */
export function restoreBox(body: string, title: string, failedUrl: string, reason?: string): string {
  const ls = lines(body).filter((l) => !l.includes(FAILED_TAG))
  const at = boxIndex(ls)
  if (at < 0) return body
  ls[at] = boxLine(title)
  const why = reason ? `: ${sanitizeReason(reason)}` : ''
  ls.splice(at + 1, 0, `> Last accept failed: [run](${failedUrl})${why} ${FAILED_TAG}`)
  return ls.join('\n')
}
