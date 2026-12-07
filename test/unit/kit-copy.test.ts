import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkPathKit } from '../../src/lib/doctor/checks'
import {
  compareVersions,
  copyVerdict,
  kitBinDir,
  kitCopyAt,
  pathKit,
  pathWithKit,
  repoKit,
} from '../../src/lib/kit-copy'

const tmp = mkdtempSync(join(tmpdir(), 'kit-copy-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const write = (file: string, text: string) => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
}

/** A kit package dir with a `dist/cli.js`. */
function kitAt(dir: string, version: string): string {
  write(join(dir, 'package.json'), JSON.stringify({ name: '@jordond/kit', version }))
  write(join(dir, 'dist/cli.js'), '')
  write(join(dir, 'bin/kit'), '')
  return dir
}

/** A repo that pins kit in `<install>/package.json`; `installed` puts a copy in its node_modules. */
function repo(name: string, opts: { install?: '.' | '.kit'; range?: string; installed?: string }): string {
  const root = join(tmp, name)
  const install = opts.install ?? '.'
  write(
    join(root, install, 'package.json'),
    JSON.stringify(opts.range === undefined ? {} : { devDependencies: { '@jordond/kit': opts.range } }),
  )
  if (opts.installed) kitAt(join(root, install, 'node_modules/@jordond/kit'), opts.installed)
  return root
}

const global = { dir: kitAt(join(tmp, 'global/node_modules/@jordond/kit'), '0.3.0'), version: '0.3.0' }

describe('which kit runs in a repo', () => {
  test('repoKit reads the pin and the installed copy from the root or .kit', () => {
    expect(repoKit(join(tmp, 'nowhere'))).toBeUndefined()
    expect(repoKit(repo('plain', {}))).toEqual({ manifest: 'package.json' })
    const root = repo('dot', { install: '.kit', range: '^0.7.1', installed: '0.7.1' })
    const dir = join(root, '.kit/node_modules/@jordond/kit')
    expect(repoKit(root)).toEqual({
      manifest: '.kit/package.json',
      range: '^0.7.1',
      installed: { dir, version: '0.7.1', cli: join(dir, 'dist/cli.js') },
    })
  })

  test('an older global kit hands off to the copy the repo has installed', () => {
    const root = repo('handoff', { install: '.kit', range: '^0.7.1', installed: '0.7.1' })
    expect(copyVerdict(root, global)).toEqual({
      kind: 'handoff',
      cli: join(root, '.kit/node_modules/@jordond/kit/dist/cli.js'),
      version: '0.7.1',
    })
  })

  test('the repo copy itself is the right one, through a symlink too', () => {
    const root = repo('own', { range: '^0.7.1', installed: '0.7.1' })
    const dir = join(root, 'node_modules/@jordond/kit')
    expect(copyVerdict(root, { dir, version: '0.7.1' })).toEqual({ kind: 'ok' })
    const link = join(tmp, 'link-to-own')
    symlinkSync(dir, link)
    expect(copyVerdict(root, { dir: link, version: '0.7.1' })).toEqual({ kind: 'ok' })
  })

  test('a pin this copy does not satisfy is a mismatch when the repo copy is not installed', () => {
    const root = repo('missing', { install: '.kit', range: '^0.7.1' })
    expect(copyVerdict(root, global)).toEqual({
      kind: 'mismatch',
      range: '^0.7.1',
      manifest: '.kit/package.json',
    })
    expect(copyVerdict(root, { dir: global.dir, version: '0.7.4' })).toEqual({ kind: 'ok' })
  })

  test('an installed copy behind the pin is flagged stale, on handoff and when it is this copy', () => {
    const root = repo('stale', { range: '0.11.5', installed: '0.11.4' })
    const dir = join(root, 'node_modules/@jordond/kit')
    const stale = { range: '0.11.5', manifest: 'package.json', version: '0.11.4' }
    expect(copyVerdict(root, { dir, version: '0.11.4' })).toEqual({ kind: 'ok', stale })
    expect(copyVerdict(root, global)).toEqual({
      kind: 'handoff',
      cli: join(dir, 'dist/cli.js'),
      version: '0.11.4',
      stale,
    })
  })

  test('a catalog: pin resolves through the workspace catalog', () => {
    const root = join(tmp, 'catalog')
    write(
      join(root, 'package.json'),
      JSON.stringify({
        workspaces: {
          packages: [],
          catalog: { '@jordond/kit': '0.11.5' },
          catalogs: { tools: { '@jordond/kit': '^0.9.0' } },
        },
        devDependencies: { '@jordond/kit': 'catalog:' },
      }),
    )
    expect(repoKit(root)?.range).toBe('0.11.5')
    write(
      join(root, 'package.json'),
      JSON.stringify({
        catalogs: { tools: { '@jordond/kit': '^0.9.0' } },
        devDependencies: { '@jordond/kit': 'catalog:tools' },
      }),
    )
    expect(repoKit(root)?.range).toBe('^0.9.0')
  })

  test('catalog forms: top-level, default, root fallback for .kit, unresolvable', () => {
    const root = join(tmp, 'catalog2')
    const pin = (name: string) => JSON.stringify({ devDependencies: { '@jordond/kit': name } })
    write(join(root, 'package.json'), JSON.stringify({ catalog: { '@jordond/kit': '^0.4.0' } }))
    write(join(root, '.kit/package.json'), pin('catalog:default'))
    expect(repoKit(root)?.range).toBe('^0.4.0')
    write(join(root, '.kit/package.json'), pin('catalog:'))
    expect(repoKit(root)?.range).toBe('^0.4.0')
    write(join(root, '.kit/package.json'), pin('catalog:nope'))
    expect(repoKit(root)?.range).toBe('catalog:nope')
    expect(copyVerdict(root, global)).toEqual({ kind: 'ok' })
    write(
      join(root, 'package.json'),
      JSON.stringify({ workspaces: { catalogs: { n: { '@jordond/kit': '~0.5.0' } } } }),
    )
    write(join(root, '.kit/package.json'), pin('catalog:n'))
    expect(repoKit(root)?.range).toBe('~0.5.0')
  })

  test('a range that is not a version range is not judged', () => {
    for (const range of ['workspace:*', 'link:../kit', 'latest', 'catalog:']) {
      expect(copyVerdict(repo(`odd-${range.replace(/\W/g, '')}`, { range }), global)).toEqual({ kind: 'ok' })
    }
    expect(copyVerdict(repo('unpinned', {}), global)).toEqual({ kind: 'ok' })
  })

  test('pathWithKit prepends once, and leaves PATH alone when there is nothing to do', () => {
    expect(pathWithKit('/k/bin', '/usr/bin:/bin')).toBe('/k/bin:/usr/bin:/bin')
    expect(pathWithKit('/k/bin', '/k/bin:/usr/bin')).toBeUndefined()
    expect(pathWithKit(undefined, '/usr/bin')).toBeUndefined()
    expect(pathWithKit('/k/bin', undefined)).toBeUndefined()
  })

  test('kitBinDir is the launcher directory of the kit holding the path', () => {
    expect(kitBinDir(join(global.dir, 'dist'))).toBe(join(global.dir, 'bin'))
    expect(kitBinDir(tmp)).toBeUndefined()
    const bare = join(tmp, 'no-launcher')
    write(join(bare, 'package.json'), JSON.stringify({ name: '@jordond/kit', version: '0.1.0' }))
    expect(kitBinDir(bare)).toBeUndefined()
  })

  test('kitCopyAt finds the package from a file inside it; pathKit follows the launcher symlink', () => {
    expect(kitCopyAt(join(global.dir, 'dist'))).toEqual(global)
    expect(kitCopyAt(tmp)).toBeUndefined()
    const bin = join(tmp, 'bin/kit')
    mkdirSync(join(tmp, 'bin'), { recursive: true })
    symlinkSync(join(global.dir, 'bin/kit'), bin)
    expect(pathKit(() => bin)?.version).toBe('0.3.0')
    expect(pathKit(() => null)).toBeUndefined()
  })

  test('doctor warns about an older kit on PATH and names the fix', () => {
    expect(compareVersions('0.3.0', '0.7.1')).toBeLessThan(0)
    expect(checkPathKit(undefined, '0.7.1', false)).toBeUndefined()
    expect(checkPathKit('0.8.0', '0.7.1', false)).toMatchObject({ status: 'ok', detail: '0.8.0' })
    const check = checkPathKit('0.3.0', '0.7.1', true)
    expect(check).toMatchObject({ id: 'kit', status: 'warn' })
    expect(check?.hint).toContain('bun add -g @jordond/kit@0.7.1')
  })
})
