import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { workspaceDependencyDirs } from '../../src/lib/workspace-deps'

const tmp = mkdtempSync(join(tmpdir(), 'kit-wsdeps-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const write = (rel: string, data: object) => {
  mkdirSync(dirname(join(tmp, rel)), { recursive: true })
  writeFileSync(join(tmp, rel), JSON.stringify(data))
}
const pkg = (name: string, deps: Record<string, string> = {}, key = 'dependencies') => ({
  name,
  [key]: deps,
})

write('package.json', { name: 'root', workspaces: ['apps/*', 'packages/*', '!packages/skipped'] })
write('bun.lock', {})
write('apps/web/package.json', pkg('web', { '@x/ui': 'workspace:*', react: '^19' }))
write('apps/api/package.json', pkg('api', { '@x/core': 'workspace:^' }, 'devDependencies'))
write('apps/loose/package.json', pkg('loose', { '@x/ui': '^1.0.0' }))
write('packages/ui/package.json', pkg('@x/ui', { '@x/core': 'workspace:*' }))
write('packages/core/package.json', pkg('@x/core', { '@x/ui': 'workspace:*' }))
write('packages/skipped/package.json', pkg('@x/skipped'))
write('apps/skips/package.json', pkg('skips', { '@x/skipped': 'workspace:*' }))
write('apps/peer/package.json', pkg('peer', { '@x/core': 'workspace:*' }, 'peerDependencies'))
write('apps/linked/package.json', pkg('linked', { shared: 'link:../../libs/shared' }))
write('libs/shared/package.json', pkg('shared'))

describe('workspaceDependencyDirs', () => {
  test('follows workspace: specs transitively, and survives a cycle', () => {
    expect(workspaceDependencyDirs(tmp, 'apps/web')).toEqual(['packages/ui', 'packages/core'])
    expect(workspaceDependencyDirs(tmp, 'packages/core')).toEqual(['packages/ui'])
  })
  test('devDependencies and peerDependencies count', () => {
    expect(workspaceDependencyDirs(tmp, 'apps/api')).toEqual(['packages/core', 'packages/ui'])
    expect(workspaceDependencyDirs(tmp, 'apps/peer')).toEqual(['packages/core', 'packages/ui'])
  })
  test('a plain version spec on a workspace package name is a workspace dependency', () => {
    expect(workspaceDependencyDirs(tmp, 'apps/loose')).toEqual(['packages/ui', 'packages/core'])
  })
  test('a name that is no workspace package is not', () => {
    expect(workspaceDependencyDirs(tmp, 'apps/web')).not.toContain('react')
  })
  test('link: specs count', () => {
    expect(workspaceDependencyDirs(tmp, 'apps/linked')).toEqual(['libs/shared'])
  })
  test('a ! pattern leaves a package out of the workspace', () => {
    expect(workspaceDependencyDirs(tmp, 'apps/skips')).toEqual([])
  })
  test('no workspaces or no package.json gives nothing', () => {
    const bare = mkdtempSync(join(tmpdir(), 'kit-wsdeps-bare-'))
    try {
      expect(workspaceDependencyDirs(bare, 'a')).toEqual([])
      writeFileSync(join(bare, 'package.json'), '{ not json')
      expect(workspaceDependencyDirs(bare, '.')).toEqual([])
    } finally {
      rmSync(bare, { recursive: true, force: true })
    }
  })
  test('workspaces as { packages }, and ** never scans node_modules', () => {
    const other = mkdtempSync(join(tmpdir(), 'kit-wsdeps-obj-'))
    try {
      const put = (rel: string, data: object) => {
        mkdirSync(join(other, rel), { recursive: true })
        writeFileSync(join(other, rel, 'package.json'), JSON.stringify(data))
      }
      put('.', { name: 'root', workspaces: { packages: ['libs/**'] } })
      writeFileSync(join(other, 'bun.lock'), '')
      put('libs/app', { name: 'app', dependencies: { lib: '*', ghost: '*' } })
      put('libs/lib', { name: 'lib' })
      // A package.json in node_modules is not a workspace package, even when a ** pattern reaches it.
      put('libs/lib/node_modules/ghost', { name: 'ghost' })
      expect(workspaceDependencyDirs(other, 'libs/app')).toEqual(['libs/lib'])
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })
})
