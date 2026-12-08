import { expect, test } from 'bun:test'
import { globalArgs } from '../../src/cli/command'
import { NEGATIVE_MARK, restoreNegatives, rewriteNegatives } from '../../src/cli/negative'
import { suggest } from '../../src/cli/suggest'
import { positionalLabel } from '../../src/cli/usage'

const args = { ...globalArgs, lat: { type: 'number' }, coords: { type: 'positional' } } as const
const M = NEGATIVE_MARK

test('a negative number becomes a marked positional', () => {
  expect(rewriteNegatives(['zz', 'a', '-33.8,151', '-.5'], args)).toEqual([
    'zz',
    'a',
    `${M}-33.8,151`,
    `${M}-.5`,
  ])
})

test('after a non-boolean long option it joins as --name=value', () => {
  expect(rewriteNegatives(['--lat', '-33.8'], args)).toEqual(['--lat=-33.8'])
  expect(rewriteNegatives(['--lat=-33.8'], args)).toEqual(['--lat=-33.8'])
})

test('after a boolean it is a positional', () => {
  expect(rewriteNegatives(['--json', '-3'], args)).toEqual(['--json', `${M}-3`])
})

test('tokens after -- and ordinary flags are untouched', () => {
  expect(rewriteNegatives(['-n', '--', '-3', '-x'], args)).toEqual(['-n', '--', '-3', '-x'])
  expect(rewriteNegatives(['-abc', '--x-1'], args)).toEqual(['-abc', '--x-1'])
})

test('a declared digit short flag keeps flag meaning', () => {
  const digit = { two: { type: 'boolean', short: '2' } } as const
  expect(rewriteNegatives(['-2'], digit)).toEqual(['-2'])
})

test('restoreNegatives strips the mark from strings and arrays', () => {
  expect(restoreNegatives(`${M}-3`)).toBe('-3')
  expect(restoreNegatives([`${M}-3`, 'a'])).toEqual(['-3', 'a'])
  expect(restoreNegatives(true)).toBe(true)
})

test('positional labels follow gunshi required-ness', () => {
  expect(positionalLabel('a', { required: true })).toBe('<a>')
  expect(positionalLabel('a', {})).toBe('<a>')
  expect(positionalLabel('a', { required: false })).toBe('[a]')
  expect(positionalLabel('a', { default: 'x' })).toBe('[a]')
  expect(positionalLabel('a', { multiple: true })).toBe('[a…]')
  expect(positionalLabel('a', { multiple: true, required: true })).toBe('<a…>')
})

test('suggest finds a flag within edit distance 2', () => {
  expect(suggest('--remot', ['--remote', '--local'])).toBe('--remote')
  expect(suggest('--zzzzzz', ['--remote'])).toBeUndefined()
})
