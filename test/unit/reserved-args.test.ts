import { expect, test } from 'bun:test'
import { reservedArgs } from '../../src/cli/discover'

const flag = { type: 'boolean' } as const

test.each(['help', 'version'])('--%s is reserved even as a plain boolean', (name) => {
  expect(reservedArgs({ [name]: flag })).toEqual([`--${name}`])
})

test.each(['json', 'dry-run', 'yes', 'verbose', 'quiet', 'bail'])(
  'global --%s: the same type passes, another type fails',
  (name) => {
    expect(reservedArgs({ [name]: flag })).toEqual([])
    expect(reservedArgs({ [name]: { type: 'string' } })).toEqual([`--${name}`])
  },
)

test('a global flag may repeat its own short but not take another', () => {
  expect(reservedArgs({ 'dry-run': { ...flag, short: 'n' } })).toEqual([])
  expect(reservedArgs({ 'dry-run': { ...flag, short: 'd' } })).toEqual(['--dry-run'])
  expect(reservedArgs({ json: { ...flag, short: 'j' } })).toEqual(['--json'])
})

test.each(['h', 'V', 'n', 'y', 'v', 'q'])('-%s is reserved as a short on another flag', (short) => {
  expect(reservedArgs({ mine: { ...flag, short } })).toEqual([`-${short}`])
})

test('a positional named after a reserved flag is reported as a positional', () => {
  expect(reservedArgs({ version: { type: 'positional' } })).toEqual(['<version>'])
})

test('`take` and its short pass', () => {
  expect(reservedArgs({ take: { type: 'string', short: 't' } })).toEqual([])
  expect(reservedArgs(undefined)).toEqual([])
})
