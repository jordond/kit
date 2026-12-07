import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { kitDir } from './fastlane'
import { compareVersions } from './kit-copy'

/**
 * kit's own `CHANGELOG.md` (the file in the package, not `kit changelog`'s output for an app):
 * `## X.Y.Z (YYYY-MM-DD)` sections with `### Features`, `### Fixes` and `### Breaking`
 * subsections. It ships in the npm package so `kit agents upgrade` can hand an agent the entries
 * between two releases, and the release workflow cuts the GitHub Release body from the same parse.
 */

export interface ChangelogSection {
  version: string
  date: string
  /** The section as written, heading included, without the blank lines around it. */
  markdown: string
}

const HEADING = /^## (\d+\.\d+\.\d+[^\s(]*) \((\d{4}-\d{2}-\d{2})\)[ \t]*$/

/** Every `## <version> (<date>)` section in file order (newest first in kit's file). */
export function parseChangelog(text: string): ChangelogSection[] {
  const out: ChangelogSection[] = []
  let current: { version: string; date: string; lines: string[] } | undefined
  const close = () => {
    if (current) {
      out.push({ version: current.version, date: current.date, markdown: current.lines.join('\n').trim() })
    }
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(HEADING)
    if (m) {
      close()
      current = { version: m[1]!, date: m[2]!, lines: [line] }
    } else if (line.startsWith('## ')) {
      // Some other level-2 heading ends the section without starting one.
      close()
      current = undefined
    } else current?.lines.push(line)
  }
  close()
  return out
}

/** The sections with `from` < version <= `to`, newest first. */
export function entriesBetween(text: string, from: string, to: string): ChangelogSection[] {
  return parseChangelog(text)
    .filter((s) => compareVersions(s.version, from) > 0 && compareVersions(s.version, to) <= 0)
    .sort((a, b) => compareVersions(b.version, a.version))
}

/** The section for exactly `version`, or undefined. */
export function sectionFor(text: string, version: string): ChangelogSection | undefined {
  return parseChangelog(text).find((s) => s.version === version)
}

/** The changelog in the installed package (`dist/cli.js` → `../CHANGELOG.md`; from `src/` the same file). */
export function kitChangelogPath(): string {
  return join(kitDir(), 'CHANGELOG.md')
}

/** kit's shipped docs dir, relative to `root` when inside it; undefined when the copy ships none. */
export function kitDocsDir(root: string): string | undefined {
  const dir = join(kitDir(), 'docs')
  if (!existsSync(join(dir, 'CONFIG.md'))) return undefined
  const rel = relative(root, dir)
  return rel && !rel.startsWith('..') ? rel : dir
}

/** The package's list of declined requests (`DECLINED.md`); undefined when the copy ships none. */
export function readKitDeclined(): string | undefined {
  const file = join(kitDir(), 'DECLINED.md')
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined
}

/** The package's changelog text; undefined when the copy does not ship one. */
export function readKitChangelog(): string | undefined {
  const file = kitChangelogPath()
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined
}
