import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KitConfig } from '../../src/config/schema'
import { doctorEntries } from '../../src/lib/doctor/entries'

// The `leftovers` entry over a real directory: what it reads, where, and when it stays quiet.

const base = mkdtempSync(join(tmpdir(), 'kit-leftovers-'))
afterAll(() => rmSync(base, { recursive: true, force: true }))

let root = ''
let n = 0
beforeEach(() => {
  root = join(base, `r${n++}`)
  mkdirSync(root, { recursive: true })
})

const put = (path: string, text: string) => {
  mkdirSync(join(root, path, '..'), { recursive: true })
  writeFileSync(join(root, path), text)
}
const EMPTY = 'source "https://rubygems.org"\n'
const STUB = JSON.stringify({ name: 'client', scripts: { build: "echo 'gradle builds it' && exit 0" } })
const CI = `jobs:\n  ci:\n    steps:\n      - uses: jordond/kit/.github/actions/setup@abc # v1\n      - name: Install\n        run: bun install\n`

const run = async (config: object) =>
  await doctorEntries(root, config as KitConfig)
    .entries.find((e) => e.id === 'leftovers')!
    .run()

describe('the leftovers entry', () => {
  test('is registered right after ci-pin', () => {
    const ids = doctorEntries(root, undefined).entries.map((e) => e.id)
    expect(ids[ids.indexOf('ci-pin') + 1]).toBe('leftovers')
  })

  test('reports a stub package.json beside a gradle target, once for two targets in one dir', async () => {
    put('apps/client/package.json', STUB)
    const c = await run({
      targets: {
        a: { kind: 'gradle', dir: 'apps/client' },
        b: { kind: 'kotlin', dir: 'apps/client' },
      },
    })
    expect(c).toMatchObject({ id: 'leftovers', status: 'warn' })
    expect(c?.detail).toBe('apps/client/package.json is a stub (its scripts only echo)')
  })

  test('skips the repo root, the install dir and a non-gradle target', async () => {
    put('package.json', STUB)
    put('web/package.json', STUB)
    expect(
      await run({ targets: { a: { kind: 'gradle', dir: '.' }, w: { kind: 'bun', dir: 'web' } } }),
    ).toBeUndefined()
  })

  test('reports a workflow step that repeats the setup install', async () => {
    put('package.json', '{}')
    put('.github/workflows/ci.yml', CI)
    const c = await run({ targets: {} })
    expect(c?.detail).toBe('.github/workflows/ci.yml: "Install" repeats the setup action\'s install')
  })

  test('the Gemfile rule runs only with a release block', async () => {
    put('Gemfile', EMPTY)
    expect(await run({ targets: {} })).toBeUndefined()
    const c = await run({ targets: {}, release: { ios: {} } })
    expect(c?.detail).toBe('Gemfile declares no gems')
  })

  test('probes fastlaneDir, gradle.root and toolchain.root, and names Gemfile.lock when it exists', async () => {
    put('fl/Gemfile', EMPTY)
    put('fl/Gemfile.lock', '')
    put('g/Gemfile', EMPTY)
    put('t/Gemfile', EMPTY)
    const c = await run({
      targets: {},
      release: { android: {}, fastlaneDir: 'fl' },
      gradle: { root: 'g' },
      toolchain: { root: 't' },
    })
    expect(c?.detail).toBe(
      'fl/Gemfile declares no gems; g/Gemfile declares no gems; t/Gemfile declares no gems',
    )
    expect(c?.hint).toContain('Delete fl/Gemfile and Gemfile.lock:')
    expect(c?.hint).toContain('Delete g/Gemfile:')
  })

  test('a gem in the Gemfile is not a leftover', async () => {
    put('Gemfile', `${EMPTY}gem "fastlane"\n`)
    expect(await run({ targets: {}, release: { ios: {} } })).toBeUndefined()
  })

  test('a directory where a file belongs does not drop the other findings', async () => {
    mkdirSync(join(root, 'Gemfile'))
    mkdirSync(join(root, 'apps/client/package.json'), { recursive: true })
    put('.github/workflows/ci.yml', CI)
    mkdirSync(join(root, '.github/workflows/x.yml'))
    put('package.json', '{}')
    const c = await run({
      targets: { a: { kind: 'gradle', dir: 'apps/client' } },
      release: { ios: {} },
    })
    expect(c?.detail).toBe('.github/workflows/ci.yml: "Install" repeats the setup action\'s install')
  })
})
