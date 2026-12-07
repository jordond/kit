import { describe, expect, test } from 'bun:test'
import type { KitConfig } from '../../src/config/schema'
import { bumpSubject } from '../../src/lib/release/version'

const changes = [
  { name: 'ios', to: '1.5.0' },
  { name: 'android', to: '1.5.0' },
]
const config = (commitMessage?: string) =>
  ({
    name: 'app',
    targets: {},
    versions: { file: 'v.toml', keys: {}, commitMessage },
  }) as unknown as KitConfig

describe('bumpSubject', () => {
  test('defaults to chore(release): <changes>', () => {
    expect(bumpSubject(config(), changes)).toBe('chore(release): ios 1.5.0, android 1.5.0')
    expect(bumpSubject({ name: 'app', targets: {} } as unknown as KitConfig, changes)).toBe(
      'chore(release): ios 1.5.0, android 1.5.0',
    )
  })

  test('every {changes} is filled', () => {
    expect(bumpSubject(config('{changes} / {changes}'), changes)).toBe(
      'ios 1.5.0, android 1.5.0 / ios 1.5.0, android 1.5.0',
    )
  })

  test('fills {changes} in versions.commitMessage', () => {
    expect(bumpSubject(config('{changes} [skip-ci]'), changes)).toBe('ios 1.5.0, android 1.5.0 [skip-ci]')
  })
})
