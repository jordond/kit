import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { configSchema } from '../../src/config/schema'
import { missingInstall } from '../../src/lib/pm'
import { installGroup, planVerbs } from '../../src/lib/targets'

const dirs: string[] = []
const ci = process.env.CI
beforeEach(() => {
  delete process.env.CI
})
afterEach(() => {
  if (ci === undefined) delete process.env.CI
  else process.env.CI = ci
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A temp repo with `files` (path → content; a path ending in `/` is a directory). */
function repo(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kit-install-')))
  dirs.push(root)
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path)
    if (path.endsWith('/')) mkdirSync(file, { recursive: true })
    else {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, content)
    }
  }
  return root
}

const pkg = JSON.stringify({ dependencies: { astro: '^7' }, scripts: { build: 'astro build' } })
const config = configSchema.parse({
  name: 'app',
  targets: {
    app: { kind: 'kotlin', dir: '.' },
    site: { kind: 'astro', dir: 'site' },
  },
})

describe('missingInstall', () => {
  test('a package.json with dependencies and no node_modules: the lockfile picks the package manager', () => {
    const root = repo({ 'site/package.json': pkg, 'site/pnpm-lock.yaml': '' })
    expect(missingInstall(join(root, 'site'), root)).toEqual({
      cmd: ['pnpm', 'install'],
      cwd: join(root, 'site'),
    })
  })
  test('installs where the lockfile is, not in the package dir', () => {
    const root = repo({ 'package.json': pkg, 'bun.lock': '', 'site/package.json': pkg })
    expect(missingInstall(join(root, 'site'), root)).toEqual({ cmd: ['bun', 'install'], cwd: root })
  })
  test('nothing when node_modules exists, or when there is nothing to install', () => {
    const installed = repo({ 'site/package.json': pkg, 'site/node_modules/': '' })
    expect(missingInstall(join(installed, 'site'), installed)).toBeUndefined()
    const empty = repo({ 'site/package.json': '{"scripts":{}}' })
    expect(missingInstall(join(empty, 'site'), empty)).toBeUndefined()
    const none = repo({ 'site/': '' })
    expect(missingInstall(join(none, 'site'), none)).toBeUndefined()
  })
})

describe('installGroup', () => {
  test('JS targets only, one command per install root', () => {
    const root = repo({ 'package.json': pkg, 'site/package.json': pkg, 'site/bun.lock': '' })
    // The kotlin target at the root does not install the root package.json.
    expect(installGroup(root, config, ['app', 'site'])).toEqual({
      title: 'install',
      commands: [{ title: 'bun install (site)', cmd: ['bun', 'install'], cwd: join(root, 'site') }],
    })
    expect(installGroup(root, config, ['app'])).toBeUndefined()
    expect(installGroup(root, config, ['app'], true)?.commands.map((c) => c.title)).toEqual(['bun install'])
  })
})

describe('planVerbs', () => {
  test('a missing install runs first; an installed target plans as before', () => {
    const root = repo({ 'site/package.json': pkg, 'site/bun.lock': '' })
    expect(planVerbs(root, config, ['build'], { targets: ['site'] }).map((g) => g.title)).toEqual([
      'install',
      'site',
    ])
    mkdirSync(join(root, 'site/node_modules'))
    expect(planVerbs(root, config, ['build'], { targets: ['site'] }).map((g) => g.title)).toEqual(['site'])
  })
  test('no install for a target the verb does not run', () => {
    const root = repo({ 'site/package.json': pkg, 'site/bun.lock': '' })
    expect(planVerbs(root, config, ['test'], { targets: ['site'] })).toEqual([])
  })
})

describe('installs under CI', () => {
  const frozen = {
    'bun.lock': ['bun', 'install', '--frozen-lockfile'],
    'pnpm-lock.yaml': ['pnpm', 'install', '--frozen-lockfile'],
    'yarn.lock': ['yarn', 'install', '--frozen-lockfile'],
    'package-lock.json': ['npm', 'ci'],
  } as const
  for (const [lock, cmd] of Object.entries(frozen)) {
    test(`${lock}: ${cmd.join(' ')}`, () => {
      const root = repo({ 'site/package.json': pkg, [`site/${lock}`]: '' })
      expect(missingInstall(join(root, 'site'), root, true)?.cmd).toEqual([...cmd])
    })
  }
  test('Yarn Berry (.yarnrc.yml, or packageManager yarn@2+) keeps --immutable; Yarn 1 does not', () => {
    const berry = repo({ 'site/package.json': pkg, 'site/yarn.lock': '', 'site/.yarnrc.yml': '' })
    expect(missingInstall(join(berry, 'site'), berry, true)?.cmd).toEqual(['yarn', 'install', '--immutable'])
    const named = JSON.stringify({ dependencies: { astro: '^7' }, packageManager: 'yarn@4.5.0' })
    const pinned = repo({ 'site/package.json': named, 'site/yarn.lock': '' })
    expect(missingInstall(join(pinned, 'site'), pinned, true)?.cmd).toEqual([
      'yarn',
      'install',
      '--immutable',
    ])
    const one = JSON.stringify({ dependencies: { astro: '^7' }, packageManager: 'yarn@1.22.22' })
    const classic = repo({ 'site/package.json': one, 'site/yarn.lock': '' })
    expect(missingInstall(join(classic, 'site'), classic, true)?.cmd).toEqual([
      'yarn',
      'install',
      '--frozen-lockfile',
    ])
  })
  test('CI=true is read from the environment; no lockfile stays a plain install', () => {
    const root = repo({ 'site/package.json': pkg, 'site/bun.lock': '', 'bare/package.json': pkg })
    process.env.CI = 'true'
    expect(missingInstall(join(root, 'site'), root)?.cmd).toEqual(['bun', 'install', '--frozen-lockfile'])
    expect(missingInstall(join(root, 'bare'), root)?.cmd).toEqual(['bun', 'install'])
    process.env.CI = '0'
    expect(missingInstall(join(root, 'site'), root)?.cmd).toEqual(['bun', 'install'])
  })
})

describe('local path dependencies', () => {
  const app = (dep: string) => JSON.stringify({ dependencies: { shared: dep, astro: '^7' } })
  const cfg = configSchema.parse({ name: 'app', targets: { site: { kind: 'astro', dir: 'site' } } })
  for (const dep of ['link:../packages/shared', 'file:../packages/shared', '../packages/shared']) {
    test(`${dep} is installed before the target`, () => {
      const root = repo({
        'site/package.json': app(dep),
        'site/bun.lock': '',
        'packages/shared/package.json': pkg,
        'packages/shared/bun.lock': '',
      })
      const g = installGroup(root, cfg, ['site'])
      expect(g?.commands.map((c) => c.cwd)).toEqual([join(root, 'packages/shared'), join(root, 'site')])
    })
  }
  test('an installed dependency is left alone', () => {
    const root = repo({
      'site/package.json': app('link:../shared'),
      'site/bun.lock': '',
      'shared/package.json': pkg,
      'shared/bun.lock': '',
      'shared/node_modules/': '',
    })
    expect(installGroup(root, cfg, ['site'])?.commands.map((c) => c.cwd)).toEqual([join(root, 'site')])
  })
})
