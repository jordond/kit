import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const DIR = join(resolve(import.meta.dir, '../..'), '.github/actions/setup')
const text = readFileSync(join(DIR, 'action.yml'), 'utf8')
type Step = { uses?: string; if?: string; name?: string; run?: string }
const doc = Bun.YAML.parse(text) as {
  inputs: Record<string, { default?: string; required?: boolean }>
  runs: { steps: Step[] }
}

describe('setup action.yml', () => {
  test('inputs: the eight names, the new ones opt-in', () => {
    expect(Object.keys(doc.inputs).sort()).toEqual(
      ['bun-version', 'install', 'java', 'kotlin-cache', 'kvm', 'mise', 'ruby', 'xcode'].sort(),
    )
    expect(doc.inputs.kvm?.default).toBe('false')
    expect(doc.inputs['kotlin-cache']?.default).toBe('false')
    expect(doc.inputs.xcode?.default).toBe('')
    for (const i of Object.values(doc.inputs)) expect(i.required).toBe(false)
  })

  test('each new step is guarded by its input', () => {
    const find = (name: string) => doc.runs.steps.find((s) => s.name === name)
    expect(find('Enable KVM')?.if).toBe("inputs.kvm == 'true' && runner.os == 'Linux'")
    expect(find('Select Xcode')?.if).toBe("inputs.xcode != '' && runner.os == 'macOS'")
    expect(find('Switch Xcode')?.if).toBe("inputs.xcode != '' && runner.os == 'macOS'")
    expect(find('Kotlin toolchain cache dirs')?.if).toBe("inputs.kotlin-cache == 'true'")
    const cache = doc.runs.steps.find(
      (s) => s.uses?.startsWith('actions/cache@') && s.if?.includes('kotlin-cache'),
    )
    expect(cache?.if).toBe("inputs.kotlin-cache == 'true'")
  })

  test('every action is pinned by a full SHA, and no input is interpolated into a script', () => {
    for (const s of doc.runs.steps) {
      if (s.uses) expect(s.uses).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/)
      expect(s.run ?? '').not.toContain('${{')
    }
  })
})

describe('select-xcode.sh', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'kit-xcode-'))
  afterAll(() => rmSync(tmp, { recursive: true, force: true }))
  const apps = join(tmp, 'apps')
  for (const a of [
    'Xcode_16.app',
    'Xcode_26.1.app',
    'Xcode_26.2.app',
    'Xcode_15.4.app',
    'Xcode_15.4_beta.app',
  ]) {
    mkdirSync(join(apps, a), { recursive: true })
  }
  mkdirSync(join(apps, 'Xcode_14.3_beta.app'))
  let n = 0
  const run = async (input: string) => {
    const out = join(tmp, `out-${n++}`)
    const proc = Bun.spawn(['bash', join(DIR, 'select-xcode.sh')], {
      env: { PATH: process.env.PATH ?? '', XCODE_INPUT: input, XCODE_APPS_DIR: apps, GITHUB_OUTPUT: out },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const code = await proc.exited
    const written = (await Bun.file(out).exists()) ? readFileSync(out, 'utf8').trim() : ''
    return { code, written }
  }
  const dev = (app: string) => `path=${apps}/${app}/Contents/Developer`

  test('an exact match wins', async () => {
    expect(await run('16')).toEqual({ code: 0, written: dev('Xcode_16.app') })
    expect(await run('26.1')).toEqual({ code: 0, written: dev('Xcode_26.1.app') })
    expect((await run('15.4')).written).toBe(dev('Xcode_15.4.app'))
  })

  test('a major picks the highest minor, and never matches another major', async () => {
    expect((await run('26')).written).toBe(dev('Xcode_26.2.app'))
    expect((await run('1')).code).toBe(1)
  })

  test('a suffixed app is the last resort', async () => {
    expect((await run('14.3')).written).toBe(dev('Xcode_14.3_beta.app'))
  })

  test('none installed exits 1; a bad input exits 2', async () => {
    expect((await run('99')).code).toBe(1)
    expect((await run('26;rm')).code).toBe(2)
    expect((await run('')).code).toBe(2)
  })
})

describe('select-xcode.sh prefers stable releases', () => {
  const pickIn = async (installed: string[], input: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'kit-xcode-stable-'))
    try {
      for (const a of installed) mkdirSync(join(dir, a))
      const proc = Bun.spawn(['bash', join(DIR, 'select-xcode.sh')], {
        env: { PATH: process.env.PATH ?? '', XCODE_INPUT: input, XCODE_APPS_DIR: dir },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const out = await new Response(proc.stdout).text()
      return { code: await proc.exited, out: out.replace(dir, '<dir>').trim() }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test('a stable 26.2 beats later betas for 26', async () => {
    const r = await pickIn(['Xcode_26.2.app', 'Xcode_26.2_beta.app', 'Xcode_26.3_beta_2.app'], '26')
    expect(r).toEqual({ code: 0, out: 'Xcode: <dir>/Xcode_26.2.app' })
  })

  test('only betas installed: the highest beta', async () => {
    const r = await pickIn(['Xcode_26.2_beta.app', 'Xcode_26.3_beta_2.app'], '26')
    expect(r).toEqual({ code: 0, out: 'Xcode: <dir>/Xcode_26.3_beta_2.app' })
  })

  test('a release candidate is skipped while a stable release exists', async () => {
    const r = await pickIn(['Xcode_26.1.app', 'Xcode_26.2_Release_Candidate.app'], '26')
    expect(r.out).toBe('Xcode: <dir>/Xcode_26.1.app')
  })
})
