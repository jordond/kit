import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { configSchema } from '../../src/config/schema'
import {
  committedManifest,
  manifestRange,
  pinVersion,
  planUpgrade,
  scanOverrides,
  upgradePrompt,
} from '../../src/lib/agents-upgrade'

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'kit-upgrade-'))
  roots.push(root)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}

const git = (root: string, ...args: string[]) =>
  Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root })

const manifest = (range: string) => JSON.stringify({ devDependencies: { '@jordond/kit': range } }, null, 2)

describe('pins', () => {
  test('pinVersion strips the range operator and refuses non-versions', () => {
    expect(pinVersion('^0.21.0')).toBe('0.21.0')
    expect(pinVersion('~0.21.1')).toBe('0.21.1')
    expect(pinVersion('0.21.0')).toBe('0.21.0')
    expect(pinVersion('0.22.0-rc.1')).toBe('0.22.0-rc.1')
    expect(pinVersion('workspace:*')).toBeUndefined()
    expect(pinVersion('catalog:')).toBeUndefined()
    expect(pinVersion(undefined)).toBeUndefined()
  })

  test('committedManifest reads HEAD, not the working tree', () => {
    const root = repo({ 'package.json': manifest('^0.19.0') })
    git(root, 'init', '-q')
    git(root, 'add', '.')
    git(root, 'commit', '-q', '-m', 'init')
    writeFileSync(join(root, 'package.json'), manifest('^0.21.0'))
    expect(pinVersion(manifestRange(committedManifest(root, 'package.json')!))).toBe('0.19.0')
    expect(committedManifest(root, '.kit/package.json')).toBeUndefined()
  })

  test('committedManifest is undefined without a commit', () => {
    const root = repo({ 'package.json': manifest('^0.19.0') })
    expect(committedManifest(root, 'package.json')).toBeUndefined()
  })
})

describe('planUpgrade', () => {
  const base = { working: '0.21.0', to: '0.21.0', toAsked: false }

  test('a pin moved in the working tree starts from the committed one', () => {
    expect(planUpgrade({ ...base, committed: '0.19.0' })).toEqual({
      action: 'prompt',
      from: '0.19.0',
      to: '0.21.0',
    })
  })

  test('--since wins over the committed pin', () => {
    expect(planUpgrade({ ...base, since: '0.20.0', committed: '0.19.0' })).toMatchObject({ from: '0.20.0' })
  })

  test('equal pins and nothing newer: nothing to do', () => {
    expect(planUpgrade({ ...base, committed: '0.21.0', latest: '0.21.0' })).toEqual({
      action: 'nothing',
      version: '0.21.0',
    })
    expect(planUpgrade({ ...base })).toEqual({ action: 'nothing', version: '0.21.0' })
  })

  test('equal pins and a newer release on npm: self-upgrade', () => {
    expect(planUpgrade({ ...base, committed: '0.21.0', latest: '0.22.0' })).toEqual({
      action: 'self-upgrade',
      from: '0.21.0',
    })
  })

  test('a pin ahead of latest (a prerelease) is left alone', () => {
    expect(planUpgrade({ ...base, working: '0.22.0-rc.1', latest: '0.21.0' }).action).toBe('nothing')
  })

  test('--to ahead of the pin self-upgrades without asking npm', () => {
    expect(planUpgrade({ ...base, to: '0.23.0', toAsked: true })).toEqual({
      action: 'self-upgrade',
      from: '0.21.0',
    })
  })

  test('since at or past to: nothing', () => {
    expect(planUpgrade({ ...base, since: '0.21.0' }).action).toBe('nothing')
    expect(planUpgrade({ ...base, since: '0.22.0' }).action).toBe('nothing')
  })
})

describe('scanOverrides', () => {
  test('lists repo commands with their override flag, and custom or verb-overridden targets', () => {
    const root = repo({
      '.kit/commands/hello.ts': "export default defineCommand({ description: 'x', run() {} })",
      '.kit/commands/test.ts': 'export default defineCommand({ override: true, run() {} })',
      '.kit/commands/_shared.ts': 'export const x = 1',
    })
    const config = configSchema.parse({
      name: 'app',
      targets: {
        api: { kind: 'worker', dir: 'api', test: 'bun test' },
        tool: { kind: 'custom', dir: 'tool' },
        web: { kind: 'vite', dir: 'web' },
      },
    })
    expect(scanOverrides(root, config)).toEqual({
      commands: [
        { path: '.kit/commands/hello.ts', override: false },
        { path: '.kit/commands/test.ts', override: true },
      ],
      targets: [
        { name: 'api', custom: false, verbs: ['test'] },
        { name: 'tool', custom: true, verbs: [] },
      ],
    })
  })

  test('a verb object with only before or mute is not an override', () => {
    const config = configSchema.parse({
      name: 'app',
      targets: {
        web: {
          kind: 'vite',
          dir: 'web',
          dev: { before: ['env sync'] },
          test: { mute: ['noise'] },
          build: { run: 'vite build' },
        },
      },
    })
    expect(scanOverrides(repo({}), config).targets).toEqual([
      { name: 'web', custom: false, verbs: ['build'] },
    ])
  })

  test('no commands dir, no targets', () => {
    expect(scanOverrides(repo({}), undefined)).toEqual({ commands: [], targets: [] })
  })
})

describe('upgradePrompt', () => {
  const entries = [
    {
      version: '0.21.0',
      date: '2026-12-03',
      markdown: '## 0.21.0 (2026-12-03)\n\n### Breaking\n\n- **x:** renamed.',
    },
    {
      version: '0.20.1',
      date: '2026-12-01',
      markdown: '## 0.20.1 (2026-12-01)\n\n### Fixes\n\n- **y:** fixed.',
    },
  ]
  const facts = {
    from: '0.20.0',
    to: '0.21.0',
    entries: entries.map((e) => e.version),
    manifest: 'package.json',
    overrides: {
      commands: [{ path: '.kit/commands/test.ts', override: true }],
      targets: [{ name: 'tool', custom: true, verbs: [] }],
    },
  }
  const prompt = upgradePrompt(facts, entries)

  test('names the range and says the pin has moved', () => {
    expect(prompt).toContain('from kit 0.20.0 to 0.21.0')
    expect(prompt).toContain('do not run it again')
  })

  test('carries the entries verbatim, newest first', () => {
    expect(prompt).toContain('- **x:** renamed.')
    expect(prompt).toContain('- **y:** fixed.')
    expect(prompt.indexOf('0.21.0 (2026')).toBeLessThan(prompt.indexOf('0.20.1 (2026'))
  })

  test('has the steps, the kit-gap report and the approval stop', () => {
    expect(prompt).toContain('Breaking is mandatory')
    expect(prompt).toContain('kit agents sync')
    expect(prompt).toContain('`kit doctor`')
    expect(prompt).toContain('`kit check`')
    expect(prompt).toContain('kit gap')
    expect(prompt).toContain('file:line')
    expect(prompt).toContain('approval before you commit')
  })

  test('lists the overrides', () => {
    expect(prompt).toContain('`.kit/commands/test.ts` (`override: true`')
    expect(prompt).toContain("target `tool`: `kind: 'custom'`")
  })

  test('an empty range points at git log', () => {
    expect(upgradePrompt({ ...facts, entries: [] }, [])).toContain('no entry between 0.20.0 and 0.21.0')
  })

  test('KIT_DEV: the prompt keeps the pin and KIT_DEV', () => {
    const dev = upgradePrompt({ ...facts, dev: '/src/kit' }, entries)
    expect(dev).toContain('from a local checkout (`KIT_DEV=/src/kit`)')
    expect(dev).toContain('Leave the pin as it is and do not run `kit upgrade`')
    expect(dev).not.toContain('already moved and installed')
  })

  test('the declined list goes in without its title, ahead of the steps', () => {
    const declined = '# Declined requests\n\nIntro.\n\n- **A thing.** Why not.\n- **B thing.** Why not.\n'
    const withList = upgradePrompt(facts, entries, declined)
    expect(withList).toContain('## Requests kit has declined')
    expect(withList).toContain('- **A thing.** Why not.\n- **B thing.** Why not.')
    expect(withList).not.toContain('# Declined requests')
    expect(withList.indexOf('## Requests kit has declined')).toBeLessThan(withList.indexOf('## Steps'))
    expect(prompt).not.toContain('## Requests kit has declined')
  })

  test('the leftovers checklist sits between the declined list and the steps', () => {
    const withList = upgradePrompt(
      facts,
      entries,
      '# Declined requests\n\nIntro.\n\n- **A thing.** Why not.\n',
    )
    const at = withList.indexOf('## Leftovers to check')
    expect(at).toBeGreaterThan(withList.indexOf('## Requests kit has declined'))
    expect(at).toBeLessThan(withList.indexOf('## Steps'))
    expect(prompt).toContain('## Leftovers to check')
    expect(prompt).toContain('github>jordond/kit//renovate/default')
    expect(prompt).toContain('dev.jordond.kit.lint')
    expect(prompt).toContain('/gradle.md')
    expect(prompt).not.toContain('gradle/README.md')
    expect(prompt).toContain('follow each hint, including its condition')
    expect(prompt).toContain('2. Work through "Leftovers to check", then look for workarounds')
  })

  test('the shipped DECLINED.md is a list the prompt can use', async () => {
    const { readKitDeclined } = await import('../../src/lib/changelog-entries')
    expect(upgradePrompt(facts, entries, readKitDeclined())).toContain(
      '- **Compose compiler stability reports**',
    )
  })
})
