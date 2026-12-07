import { expect, test } from 'bun:test'
import { reservedArgs } from '../../src/cli/discover'

const flag = { type: 'boolean' } as const

test.each(['help', 'version', 'json', 'dry-run', 'yes', 'verbose', 'quiet', 'bail'])(
  '--%s is reserved by name',
  (name) => {
    expect(reservedArgs({ [name]: flag })).toEqual([`--${name}`])
  },
)

test.each(['h', 'V', 'n', 'y', 'v', 'q'])('-%s is reserved as a short', (short) => {
  expect(reservedArgs({ mine: { ...flag, short } })).toEqual([`-${short}`])
})

test('`take` and its short pass', () => {
  expect(reservedArgs({ take: { type: 'string', short: 't' } })).toEqual([])
  expect(reservedArgs(undefined)).toEqual([])
})
