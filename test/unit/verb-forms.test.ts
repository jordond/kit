import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configSchema } from '../../src/config/schema'
import { gradleReleaseArtifact } from '../../src/lib/release-artifact'
import { beforeSteps, muteRegExp, planVerbs, targetCommands } from '../../src/lib/targets'

const root = mkdtempSync(join(tmpdir(), 'kit-verb-forms-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** A package dir under the temp repo with the given scripts (or no package.json at all). */
function pkg(dir: string, scripts?: Record<string, string>): void {
  mkdirSync(join(root, dir), { recursive: true })
  if (scripts) writeFileSync(join(root, dir, 'package.json'), JSON.stringify({ scripts }))
}
pkg('with', { lint: 'x', format: 'x', typecheck: 'x', test: 'x', build: 'x' })
pkg('without', {})

const parse = (targets: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  configSchema.parse({ name: 'x', targets, ...extra })

describe('object form', () => {
  test('run overrides, absent run keeps the kind default', () => {
    const c = parse({
      a: { kind: 'custom', dir: '.', lint: { run: 'my lint' } },
      b: { kind: 'worker', dir: 'with', build: { before: ['env sync'] } },
    })
    expect(targetCommands(root, c, 'a', 'lint')![0]!.cmd).toEqual(['sh', '-c', 'my lint'])
    expect(targetCommands(root, c, 'b', 'build')![0]!.cmd.join(' ')).toContain('wrangler deploy --dry-run')
  })
  test('run: false turns the verb off', () => {
    const c = parse({ a: { kind: 'package', dir: 'with', test: { run: false } } })
    expect(targetCommands(root, c, 'a', 'test')).toBeUndefined()
  })
  test('every verb takes it; unknown keys and bad regexes are refused', () => {
    for (const verb of ['lint', 'format', 'typecheck', 'test', 'build', 'dev', 'deploy']) {
      const ok = configSchema.safeParse({
        name: 'x',
        targets: { a: { kind: 'custom', dir: '.', [verb]: { run: 'x', before: ['env sync'], mute: 'x' } } },
      })
      expect(ok.success).toBe(true)
    }
    const bad = (verb: unknown) =>
      configSchema.safeParse({ name: 'x', targets: { a: { kind: 'custom', dir: '.', test: verb } } }).success
    expect(bad({ nope: 1 })).toBe(false)
    expect(bad({ mute: '(' })).toBe(false)
    expect(bad({ release: 'x' })).toBe(false)
    // An empty `mute` would match every line.
    for (const mute of ['', [], [''], ['ok', '']]) expect(bad({ run: 'x', mute })).toBe(false)
  })
  test('mute reaches the planned commands; a list matches any entry', () => {
    const c = parse({ a: { kind: 'custom', dir: '.', test: { run: 'go', mute: ['foo', 'ba+r'] } } })
    const mute = targetCommands(root, c, 'a', 'test')![0]!.mute!
    expect(mute.test('a foo b')).toBe(true)
    expect(mute.test('baaar')).toBe(true)
    expect(mute.test('other')).toBe(false)
    expect(muteRegExp('x|y').test('y')).toBe(true)
  })
  test('mute applies to the kind default too', () => {
    const c = parse({ a: { kind: 'package', dir: 'with', test: { mute: 'noise' } } })
    expect(targetCommands(root, c, 'a', 'test')![0]!.mute!.test('noise here')).toBe(true)
  })
})

describe('before', () => {
  const c = parse({
    a: { kind: 'custom', dir: '.', dev: { run: 'x', before: ['env sync'] } },
    b: { kind: 'custom', dir: '.', dev: { run: 'y', before: ['env sync', 'codegen'] } },
    c: { kind: 'custom', dir: '.', dev: 'z' },
  })
  test('each distinct kit command once, in target order', () => {
    expect(beforeSteps(c, ['a', 'b', 'c'], ['dev']).map((s) => s.title)).toEqual([
      'kit env sync',
      'kit codegen',
    ])
  })
  test('nothing when no selected target declares it', () => {
    expect(beforeSteps(c, ['c'], ['dev'])).toEqual([])
  })
  test('an entry with flags and a target name passes through as separate args', () => {
    const f = parse({
      a: {
        kind: 'custom',
        dir: '.',
        deploy: { run: 'x', before: ['env sync', 'env check --workers edge'] },
      },
    })
    const steps = beforeSteps(f, ['a'], ['deploy'])
    expect(steps.map((s) => s.title)).toEqual(['kit env sync', 'kit env check --workers edge'])
    expect(steps[1]!.cmd.slice(-4)).toEqual(['env', 'check', '--workers', 'edge'])
  })
  test('--yes reaches the child kit', () => {
    expect(beforeSteps(c, ['a'], ['dev'], true)[0]!.cmd.at(-1)).toBe('--yes')
  })
  test('planVerbs runs it once, ahead of the targets, for the verb', () => {
    const t = parse({
      a: { kind: 'custom', dir: '.', test: { run: 'ta', before: ['env sync'] } },
      b: { kind: 'custom', dir: '.', test: { run: 'tb', before: ['env sync'] } },
      c: { kind: 'custom', dir: '.', lint: { run: 'l', before: ['other'] } },
    })
    const groups = planVerbs(root, t, ['test'], {})
    expect(groups.map((g) => g.title)).toEqual(['before', 'a', 'b'])
    expect(groups[0]!.commands).toHaveLength(1)
  })
  test('a target the run skips does not trigger it', () => {
    const t = parse({
      a: { kind: 'custom', dir: 'one', test: { run: 'ta', before: ['env sync'] } },
      b: { kind: 'custom', dir: 'two', test: 'tb' },
    })
    const groups = planVerbs(root, t, ['test'], { affected: ['two/x.ts'] })
    expect(groups.map((g) => g.title)).toEqual(['b'])
  })
})

describe('--release', () => {
  const release = { android: { module: ':android', packageName: 'x.y' } }
  const gradle = (build: unknown) =>
    parse({ client: { kind: 'gradle', dir: '.', build } }, { release, gradle: { root: '.' } })
  const tasks = (c: ReturnType<typeof gradle>, opts = {}) =>
    targetCommands(root, c, 'client', 'build', { release: 'aab', ...opts })![0]!.cmd.slice(1)

  test('a debug build override does not run on a release build', () => {
    for (const build of [':android:assembleDebug', { run: ':android:assembleDebug' }]) {
      const c = gradle(build)
      expect(tasks(c)).toEqual([':android:bundleRelease'])
      expect(tasks(c, { release: 'apk' })).toEqual([':android:assembleRelease'])
      expect(targetCommands(root, c, 'client', 'build')![0]!.cmd.slice(1)).toEqual([':android:assembleDebug'])
    }
  })
  test('build.release names the release task', () => {
    const c = gradle({ run: ':android:assembleDebug', release: ':android:bundleProdRelease' })
    expect(tasks(c)).toEqual([':android:bundleProdRelease'])
    expect(targetCommands(root, c, 'client', 'build')![0]!.cmd.slice(1)).toEqual([':android:assembleDebug'])
  })
  test('build: false turns release builds off too', () => {
    expect(targetCommands(root, gradle(false), 'client', 'build', { release: 'aab' })).toBeUndefined()
    expect(
      targetCommands(root, gradle({ run: false }), 'client', 'build', { release: 'aab' }),
    ).toBeUndefined()
  })
  test('build.release can be a shell command', () => {
    const c = gradle({ release: 'make release' })
    expect(targetCommands(root, c, 'client', 'build', { release: 'aab' })![0]!.cmd).toEqual([
      'sh',
      '-c',
      'make release',
    ])
  })
  test('the newest release artifact is found', () => {
    const c = gradle(undefined)
    const dir = join(root, 'android/build/outputs/bundle/release')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'old.aab'), '')
    writeFileSync(join(dir, 'new.aab'), '')
    utimesSync(join(dir, 'old.aab'), new Date(1000), new Date(1000))
    expect(gradleReleaseArtifact(root, c, 'aab')).toBe('android/build/outputs/bundle/release/new.aab')
    expect(gradleReleaseArtifact(root, c, 'apk')).toBeUndefined()
  })
})

describe('package scripts first', () => {
  const verbs = ['lint', 'format', 'typecheck', 'test'] as const
  for (const kind of ['worker', 'vite', 'astro'] as const) {
    test(`${kind}: runs the script when there is one`, () => {
      const c = parse({ a: { kind, dir: 'with' } })
      for (const v of verbs) expect(targetCommands(root, c, 'a', v)![0]!.title).toEndWith(`run ${v}`)
    })
    test(`${kind}: nothing without scripts, but astro typecheck is astro check`, () => {
      const c = parse({ a: { kind, dir: 'without' } })
      for (const v of verbs) {
        const cmds = targetCommands(root, c, 'a', v)
        if (kind === 'astro' && v === 'typecheck') expect(cmds![0]!.title).toBe('astro check')
        else expect(cmds).toBeUndefined()
      }
    })
    test(`${kind}: explicit config wins over the script`, () => {
      const c = parse({ a: { kind, dir: 'with', lint: 'biome check', format: false } })
      expect(targetCommands(root, c, 'a', 'lint')![0]!.cmd).toEqual(['sh', '-c', 'biome check'])
      expect(targetCommands(root, c, 'a', 'format')).toBeUndefined()
    })
  }
  test('astro: typecheck falls back to astro check only when nothing else type-checks', () => {
    const own = parse({ a: { kind: 'astro', dir: 'with' } })
    expect(targetCommands(root, own, 'a', 'typecheck')![0]!.title).toEndWith('run typecheck')
    const ws = parse({ a: { kind: 'astro', dir: 'without' } }, { workspace: { typecheck: 'tsc' } })
    expect(targetCommands(root, ws, 'a', 'typecheck') ?? []).toEqual([])
    const wsOwn = parse({ a: { kind: 'astro', dir: 'with' } }, { workspace: { typecheck: 'tsc' } })
    expect(targetCommands(root, wsOwn, 'a', 'typecheck') ?? []).toEqual([])
    const lintWs = parse({ a: { kind: 'astro', dir: 'without' } }, { workspace: { lint: 'biome check' } })
    expect(targetCommands(root, lintWs, 'a', 'lint')).toBeUndefined()
    expect(targetCommands(root, lintWs, 'a', 'typecheck')![0]!.title).toBe('astro check')
  })
  test('astro: lint never runs astro check; check plans it once', () => {
    const c = parse({ a: { kind: 'astro', dir: 'without' } })
    expect(targetCommands(root, c, 'a', 'lint')).toBeUndefined()
    const titles = planVerbs(root, c, ['lint', 'typecheck']).flatMap((g) => g.commands.map((x) => x.title))
    expect(titles.filter((t) => t === 'astro check')).toHaveLength(1)
  })
  test('package kind: the same-named script, nothing else', () => {
    const c = parse({ a: { kind: 'package', dir: 'with' }, b: { kind: 'package', dir: 'without' } })
    for (const v of [...verbs, 'build'] as const) {
      expect(targetCommands(root, c, 'a', v)![0]!.title).toEndWith(`run ${v}`)
      expect(targetCommands(root, c, 'b', v)).toBeUndefined()
    }
    expect(targetCommands(root, c, 'a', 'dev')).toBeUndefined()
    expect(targetCommands(root, c, 'a', 'deploy')).toBeUndefined()
  })
})

describe('doctor: the ktlint check', () => {
  const entry = async (kotlin: object) => {
    const c = parse({ app: { kind: 'kotlin', dir: '.', ...kotlin } })
    const { doctorEntries } = await import('../../src/lib/doctor/entries')
    return doctorEntries(root, c)
      .entries.find((e) => e.id === 'ktlint')!
      .run()
  }
  test('an object form without `run` (only `mute`) still uses ktlint', async () => {
    expect(await entry({ lint: { mute: 'x' }, format: { mute: 'x' } })).toBeDefined()
  })
  test('both verbs overridden: ktlint is not needed', async () => {
    expect(await entry({ lint: 'x', format: { run: 'y', mute: 'z' } })).toBeUndefined()
  })
})
