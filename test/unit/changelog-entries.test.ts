import { describe, expect, test } from 'bun:test'
import { entriesBetween, parseChangelog, readKitChangelog, sectionFor } from '../../src/lib/changelog-entries'

const FIXTURE = `# Changelog

## 0.10.0 (2026-03-01)

### Breaking

- **config:** \`a\` is now \`b\`.

### Features

- **x:** new thing.

## 0.9.1 (2026-02-01)

### Fixes

- **y:** fixed.

## 0.9.0 (2026-01-01)

### Features

- **z:** older.

## 0.2.0 (2025-12-01)

### Features

- ancient.
`

describe('changelog entries', () => {
  test('parses every section with its raw markdown', () => {
    const all = parseChangelog(FIXTURE)
    expect(all.map((s) => s.version)).toEqual(['0.10.0', '0.9.1', '0.9.0', '0.2.0'])
    expect(all[0]!.date).toBe('2026-03-01')
    expect(all[0]!.markdown.startsWith('## 0.10.0 (2026-03-01)\n\n### Breaking')).toBe(true)
    expect(all[0]!.markdown).toContain('- **x:** new thing.')
    expect(all[0]!.markdown).not.toContain('0.9.1')
  })

  test('from is exclusive, to is inclusive, newest first, compared as versions', () => {
    expect(entriesBetween(FIXTURE, '0.9.0', '0.10.0').map((s) => s.version)).toEqual(['0.10.0', '0.9.1'])
    expect(entriesBetween(FIXTURE, '0.2.0', '0.9.1').map((s) => s.version)).toEqual(['0.9.1', '0.9.0'])
    expect(entriesBetween(FIXTURE, '0.10.0', '0.10.0')).toEqual([])
    expect(entriesBetween(FIXTURE, '0.10.0', '0.9.0')).toEqual([])
  })

  test('sectionFor finds an exact version', () => {
    expect(sectionFor(FIXTURE, '0.9.1')?.markdown).toContain('**y:** fixed')
    expect(sectionFor(FIXTURE, '0.9')).toBeUndefined()
    expect(sectionFor(FIXTURE, '1.0.0')).toBeUndefined()
  })

  test("the package's own changelog is readable and parses", () => {
    const text = readKitChangelog()
    expect(text).toBeDefined()
    expect(parseChangelog(text!).length).toBeGreaterThan(0)
  })
})
