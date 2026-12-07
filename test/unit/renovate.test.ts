import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import pkg from '../../package.json' with { type: 'json' }
import { checkCiPin } from '../../src/commands/doctor'
import { bumpPin, KIT_PACKAGE, repinWorkflow } from '../../src/lib/kitref'

// renovate/default.json: the shared preset (`github>jordond/kit//renovate/default`). Renovate itself
// is not run here (no network in `bun test`): these pin the rules kit relies on and the ref format
// both sides read and write. The `renovate` job in .github/workflows/ci.yml runs Renovate's
// renovate-config-validator on the preset and the template configs.
const KIT = resolve(import.meta.dir, '../..')

interface Rule {
  description?: string
  matchManagers?: string[]
  matchPackageNames?: string[]
  groupName?: string
  rangeStrategy?: string
  pinDigests?: boolean
}
const preset = JSON.parse(readFileSync(join(KIT, 'renovate/default.json'), 'utf8')) as {
  $schema?: string
  description?: string
  packageRules: Rule[]
}
const rulesFor = (manager: string, name: string) =>
  preset.packageRules.filter((r) => r.matchManagers?.includes(manager) && r.matchPackageNames?.includes(name))

describe('renovate/default.json', () => {
  test('is a preset: a schema, a description and package rules only', () => {
    expect(preset.$schema).toBe('https://docs.renovatebot.com/renovate-schema.json')
    expect(preset.description).toContain('github>jordond/kit//renovate/default')
    expect(Object.keys(preset).sort()).toEqual(['$schema', 'description', 'packageRules'])
    for (const rule of preset.packageRules) {
      expect(rule.description).toBeTruthy()
      expect(rule.matchManagers?.length).toBeGreaterThan(0)
      expect(rule.matchPackageNames?.length).toBeGreaterThan(0)
    }
  })

  test('the npm pin and the workflow refs share one group, so they move in one PR', () => {
    const npm = rulesFor('npm', KIT_PACKAGE).map((r) => r.groupName)
    const actions = rulesFor('github-actions', 'jordond/kit').map((r) => r.groupName)
    expect(npm.filter(Boolean)).toEqual(['kit'])
    expect(actions.filter(Boolean)).toEqual(['kit'])
  })

  test('the package.json range always moves, as `kit upgrade` moves it', () => {
    expect(rulesFor('npm', KIT_PACKAGE).some((r) => r.rangeStrategy === 'bump')).toBe(true)
    // What "bump" writes for ^0.6.0 → 0.6.1 is what bumpPin writes.
    expect(bumpPin(`{ "devDependencies": { "${KIT_PACKAGE}": "^0.6.0" } }`, '0.6.1')?.to).toBe('^0.6.1')
  })

  test('workflow refs are pinned to a digest', () => {
    expect(rulesFor('github-actions', 'jordond/kit').some((r) => r.pinDigests === true)).toBe(true)
  })

  test('a digest-pinned ref with a version comment, as Renovate writes it, is what kit reads and rewrites', () => {
    const line = (sha: string, v: string) =>
      `      - uses: jordond/kit/.github/actions/setup@${sha} # v${v}\n` +
      `    uses: jordond/kit/.github/workflows/mobile-distribute.yml@${sha} # v${v}\n`
    const renovated = line('b'.repeat(40), '0.7.0')
    expect(checkCiPin([{ file: 'ci.yml', text: renovated }], '^0.7.0', true).status).toBe('ok')
    // Only one of the two moved: the state `kit doctor --ci` exists to catch.
    expect(checkCiPin([{ file: 'ci.yml', text: renovated }], '^0.6.0', true).status).toBe('fail')
    expect(repinWorkflow(line('a'.repeat(40), '0.6.0'), '0.7.0', 'b'.repeat(40))).toEqual({
      text: renovated,
      count: 2,
    })
  })

  test('CI validates the preset, the repo config and both templates with a pinned Renovate', () => {
    const ci = readFileSync(join(KIT, '.github/workflows/ci.yml'), 'utf8')
    const job = ci.slice(ci.indexOf('\n  renovate:'))
    expect(job).toMatch(/renovate@\d+\.\d+\.\d+ -- renovate-config-validator --strict/)
    for (const file of [
      'renovate/default.json',
      'renovate/kotlin-toolchain.json',
      '.github/renovate.json',
      'templates/gradle/renovate.json',
      'templates/toolchain/renovate.json',
    ])
      expect(job).toContain(file)
    // Actions stay pinned to a commit with a version comment, like the rest of the workflow.
    for (const uses of job.match(/uses: .*/g) ?? []) expect(uses).toMatch(/@[0-9a-f]{40} # v\d+/)
  })

  test('stays out of the npm tarball: Renovate reads it from the GitHub repo', () => {
    expect(pkg.files.some((f) => f === 'renovate' || f.startsWith('renovate/'))).toBe(false)
  })
})

// renovate/kotlin-toolchain.json: the Kotlin Toolchain wrapper version and inline module.yaml coordinates.
describe('renovate/kotlin-toolchain.json', () => {
  interface Manager {
    managerFilePatterns: string[]
    matchStrings: string[]
  }
  const kt = JSON.parse(readFileSync(join(KIT, 'renovate/kotlin-toolchain.json'), 'utf8')) as {
    $schema?: string
    description?: string
    customManagers: Manager[]
    packageRules: { matchPackageNames?: string[]; groupName?: string }[]
  }
  const [wrapper, modules] = kt.customManagers as [Manager, Manager]
  // Renovate's `/re/` file patterns and named-group match strings, as JS regexes.
  const filePattern = (p: string) => new RegExp(p.slice(1, -1))
  const matches = (re: string, text: string, flags: string) =>
    [...text.matchAll(new RegExp(re, flags))].map((m) => ({ ...m.groups }))

  test('is a documented preset', () => {
    expect(kt.$schema).toBeString()
    expect(kt.description).toContain('github>jordond/kit//renovate/kotlin-toolchain')
    expect(
      kt.packageRules.some((r) => r.matchPackageNames?.includes('org.jetbrains.kotlin:kotlin-cli')),
    ).toBe(true)
  })

  test('every pattern compiles', () => {
    for (const m of kt.customManagers) {
      for (const p of m.managerFilePatterns) expect(() => filePattern(p)).not.toThrow()
      for (const s of m.matchStrings) expect(() => new RegExp(s, 'g')).not.toThrow()
    }
  })

  test('the wrapper string finds the pinned version', () => {
    const text = readFileSync(join(KIT, 'test/fixtures/deps-toolchain/kotlin'), 'utf8')
    expect(matches(wrapper.matchStrings[0]!, text, 'g')).toEqual([{ currentValue: '0.14.1' }])
  })

  test('file patterns match the wrapper anywhere in the repo, and not a directory of that name', () => {
    const hit = (p: string) => wrapper.managerFilePatterns.some((re) => filePattern(re).test(p))
    expect(hit('kotlin')).toBe(true)
    expect(hit('mobile/kotlin.bat')).toBe(true)
    expect(hit('src/kotlin/x')).toBe(false)
    expect(modules.managerFilePatterns.some((re) => filePattern(re).test('mobile/core/module.yaml'))).toBe(
      true,
    )
  })

  test('the module string finds every line under the g flag alone, consecutive ones too', () => {
    const text =
      'dependencies:\n  - g:a:1.0\n  - g:b:2.0\r\n  - $libs.x\n  - g:c:3.0: exported\n  - dev.x:y:1.6.0'
    const g = matches(modules.matchStrings[0]!, text, 'g')
    expect(matches(modules.matchStrings[0]!, text, 'gm')).toEqual(g)
    expect(g).toEqual(
      [
        { depName: 'g:a', currentValue: '1.0' },
        { depName: 'g:b', currentValue: '2.0' },
        { depName: 'g:c', currentValue: '3.0' },
        { depName: 'dev.x', currentValue: '1.6.0' },
      ].map((m) => (m.depName === 'dev.x' ? { ...m, depName: 'dev.x:y' } : m)),
    )
  })

  test('the module string reads dependency: lines and skips comments, prose and non-coordinates', () => {
    const re = modules.matchStrings[0]!
    expect(matches(re, '  dependency: dev.zacsweers.metro:compiler:1.6.0\n', 'g')).toEqual([
      { depName: 'dev.zacsweers.metro:compiler', currentValue: '1.6.0' },
    ])
    expect(matches(re, '  - dependency: g:a:1.0\n    exported: true\n', 'g')).toEqual([
      { depName: 'g:a', currentValue: '1.0' },
    ])
    expect(matches(re, '  - $libs.x\n', 'g')).toEqual([])
    expect(matches(re, '  # - g:a:1.0\n', 'g')).toEqual([])
    expect(matches(re, 'description: pick one - a:b:1.0\n', 'g')).toEqual([])
    expect(matches(re, '    repository: "https://x.git"\n    version: "1"\n', 'g')).toEqual([])
  })

  test('the kotlin-cli rule never takes a nightly, and module.yaml coordinates see Google Maven', () => {
    const rules = kt.packageRules as {
      matchPackageNames?: string[]
      allowedVersions?: string
      registryUrls?: string[]
    }[]
    const cli = rules.find((r) => r.matchPackageNames?.includes('org.jetbrains.kotlin:kotlin-cli'))!
    expect(cli.allowedVersions).toBe('!/-dev-/')
    expect(rules.find((r) => r.registryUrls)?.registryUrls).toContain('https://maven.google.com')
  })
})
