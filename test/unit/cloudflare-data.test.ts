import { expect, test } from 'bun:test'
import { parseD1Results } from '../../src/lib/cloudflare-data'

const doc = '[{"results":[{"n":1}],"success":true},{"results":[{"n":2}],"success":true}]'

test('parseD1Results reads clean output, one entry per statement', () => {
  const statements = parseD1Results(doc)
  expect(statements?.map((s) => s.results)).toEqual([[{ n: 1 }], [{ n: 2 }]])
})

test('parseD1Results skips a banner before the document', () => {
  const banner = ' wrangler 4.170.0\n-----------------\n'
  expect(parseD1Results(`${banner}${doc}`)?.[1]?.results).toEqual([{ n: 2 }])
})

test('parseD1Results gives undefined for anything that is not statement results', () => {
  expect(parseD1Results('Error: no such table')).toBeUndefined()
  expect(parseD1Results('')).toBeUndefined()
  expect(parseD1Results('{"results":[]}')).toBeUndefined()
  expect(parseD1Results('[{"success":true}]')).toBeUndefined()
})
