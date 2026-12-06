/**
 * The release workflow's changelog step: `bun scripts/changelog-section.ts <version> [out-file]`.
 * Exits 1 when CHANGELOG.md has no `## <version> (` heading; otherwise writes that section to the
 * file (or stdout). Uses the same parser as `kit agents upgrade`.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { sectionFor } from '../src/lib/changelog-entries'

const [version, out] = process.argv.slice(2)
if (!version) {
  console.error('usage: changelog-section.ts <version> [out-file]')
  process.exit(2)
}
const section = sectionFor(readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8'), version)
if (!section) {
  console.error(
    `::error::CHANGELOG.md has no "## ${version} (" section; add the release notes before tagging.`,
  )
  process.exit(1)
}
if (out) writeFileSync(out, `${section.markdown}\n`)
else process.stdout.write(`${section.markdown}\n`)
