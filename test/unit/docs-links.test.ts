import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')

const FILES = [
  'README.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'DECLINED.md',
  'gradle/README.md',
  '.github/actions/setup/README.md',
  ...readdirSync(join(ROOT, 'docs'))
    .filter((name) => name.endsWith('.md'))
    .map((name) => `docs/${name}`),
]

/** The markdown with fenced code blocks emptied, line numbers kept. */
function withoutFences(markdown: string): string {
  let fence: string | undefined
  return markdown
    .split('\n')
    .map((line) => {
      const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
      if (fence === undefined) {
        if (!marker) return line
        fence = marker[1]!
      } else if (marker?.[1]!.startsWith(fence) && marker[2]!.trim() === '') {
        fence = undefined
      }
      return ''
    })
    .join('\n')
}

/** Blanks inline code, which may wrap within a paragraph, line numbers kept. */
function withoutCodeSpans(markdown: string): string {
  return markdown.replace(/(?<!`)(`+)(?!`)(?:(?!\n\s*\n)[^])*?(?<!`)\1(?!`)/g, (span) =>
    span.replace(/[^\n]/g, ' '),
  )
}

/** The ids GitHub gives a page: one per heading, plus explicit `<a id="…">` anchors. */
function anchors(markdown: string): Set<string> {
  const text = withoutFences(markdown)
  const ids = new Set<string>()
  for (const [, heading] of text.matchAll(/^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/gm)) {
    const slug = heading!
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}_\- ]/gu, '')
      .replaceAll(' ', '-')
    let id = slug
    for (let n = 1; ids.has(id); n++) id = `${slug}-${n}`
    ids.add(id)
  }
  for (const [, id] of withoutCodeSpans(text).matchAll(/<a\s+id="([^"]+)"/g)) ids.add(id!)
  return ids
}

/** Relative links, each with the 1-based line its target is on. */
function relativeLinks(markdown: string): { line: number; link: string }[] {
  return withoutCodeSpans(withoutFences(markdown))
    .split('\n')
    .flatMap((text, i) =>
      [...text.matchAll(/\]\(([^)\s]+)[^)]*\)/g)].map((match) => ({ line: i + 1, link: match[1]! })),
    )
    .filter(({ link }) => !/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(link))
}

function brokenLinks(file: string): string[] {
  const markdown = readFileSync(join(ROOT, file), 'utf8')
  return relativeLinks(markdown).flatMap(({ line, link }) => {
    const [path, fragment] = link.split('#', 2) as [string, string | undefined]
    const target = path === '' ? join(ROOT, file) : join(ROOT, dirname(file), path)
    if (!existsSync(target)) return [`${file}:${line} ${link} (no such file)`]
    if (!fragment || !target.endsWith('.md')) return []
    return anchors(readFileSync(target, 'utf8')).has(fragment)
      ? []
      : [`${file}:${line} ${link} (no such heading)`]
  })
}

describe('docs links', () => {
  test.each(FILES)('%s has no broken relative link', (file) => {
    expect(brokenLinks(file)).toEqual([])
  })

  test('anchors follow GitHub: punctuation dropped, repeats numbered, fences skipped', () => {
    const page = [
      '# Your own `--json` document',
      '## CI',
      '## CI',
      '## [Linked](x.md) name',
      '<a id="by-hand"></a>**Lead-in.**',
      '```sh',
      '# a comment',
      '```',
    ].join('\n')
    expect([...anchors(page)]).toEqual(['your-own---json-document', 'ci', 'ci-1', 'linked-name', 'by-hand'])
  })

  test('links in code and absolute URLs are not collected', () => {
    const page = [
      'See [`kit`](a.md#b), `[code](no.md)` and [site](https://example.com/x.md).',
      '```md',
      '[fenced](no.md)',
      '```',
      '[two',
      'lines](c.md) and [here](#d)',
    ].join('\n')
    expect(relativeLinks(page)).toEqual([
      { line: 1, link: 'a.md#b' },
      { line: 6, link: 'c.md' },
      { line: 6, link: '#d' },
    ])
  })
})
