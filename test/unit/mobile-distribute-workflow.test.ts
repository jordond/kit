import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** The reusable mobile-distribute workflow: its shape, and its Validate and kit steps run under bash. */

const FILE = join(resolve(import.meta.dir, '../..'), '.github/workflows/mobile-distribute.yml')
const text = readFileSync(FILE, 'utf8')
type Step = { uses?: string; run?: string; name?: string }
const doc = Bun.YAML.parse(text) as {
  on: { workflow_call: { inputs: Record<string, { description?: string }> } }
  jobs: Record<string, { 'runs-on': string; 'timeout-minutes': string; steps: Step[] }>
}
const steps = doc.jobs.distribute!.steps
const validate = steps.find((s) => s.name === 'Validate inputs')!.run!
const kitStep = steps.find((s) => s.name?.startsWith('kit '))!.run!

const tmp = mkdtempSync(join(tmpdir(), 'kit-distribute-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
const nm = join(tmp, 'node_modules')
mkdirSync(join(nm, '.bin'), { recursive: true })
writeFileSync(join(nm, '.bin/kit'), '#!/usr/bin/env bash\necho "$*"\n')
chmodSync(join(nm, '.bin/kit'), 0o755)

const bash = async (script: string, env: Record<string, string>) => {
  const proc = Bun.spawn(['bash', '-e', '-o', 'pipefail', '-c', script], {
    env: { PATH: process.env.PATH ?? '', KIT_NODE_MODULES: nm, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const out = await new Response(proc.stdout).text()
  return { code: await proc.exited, out: out.trim() }
}

describe('mobile-distribute.yml', () => {
  test('inputs are unchanged (backward compatible)', () => {
    expect(Object.keys(doc.on.workflow_call.inputs).sort()).toEqual(
      [
        'app-version',
        'build',
        'bun-version',
        'draft',
        'environment',
        'from',
        'java-version',
        'listing',
        'notes',
        'operation',
        'percent',
        'platform',
        'rollout',
        'rollout-action',
        'ruby-version',
        'runs-on',
        'skip',
        'track',
      ].sort(),
    )
    expect(doc.on.workflow_call.inputs.platform?.description).toContain('mobile')
  })

  test('mobile runs on macOS and gets the longer timeout', () => {
    const job = doc.jobs.distribute!
    expect(job['runs-on']).toContain("inputs.platform == 'mobile'")
    expect(job['timeout-minutes']).toBe("${{ inputs.platform == 'mobile' && 150 || 90 }}")
  })

  test('every action is pinned by a full SHA, and no input is interpolated into a script', () => {
    const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]!)
    expect(uses.length).toBeGreaterThan(5)
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/)
    for (const step of steps) expect(step.run ?? '').not.toContain('${{')
  })

  test('Validate: mobile is release only and takes no build', async () => {
    const base = { TRACK: 'beta', OPERATION: 'release', FROM: '', ROLLOUT_ACTION: '', PERCENT: '', BUILD: '' }
    expect((await bash(validate, { ...base, PLATFORM: 'mobile' })).code).toBe(0)
    expect(
      (await bash(validate, { ...base, PLATFORM: 'mobile', OPERATION: 'promote', FROM: 'beta' })).code,
    ).toBe(2)
    expect((await bash(validate, { ...base, PLATFORM: 'mobile', BUILD: '5' })).code).toBe(2)
    expect((await bash(validate, { ...base, PLATFORM: 'ios' })).code).toBe(0)
    expect((await bash(validate, { ...base, PLATFORM: 'tv' })).code).toBe(2)
  })

  test('kit step: mobile runs `kit release mobile`, ios keeps --build', async () => {
    const base = {
      TRACK: 'beta',
      OPERATION: 'release',
      FROM: '',
      APP_VERSION: '',
      ROLLOUT_ACTION: '',
      PERCENT: '',
      BUILD: '',
      NOTES: '',
      ROLLOUT: '',
      DRAFT: 'false',
      LISTING: 'false',
      SKIP: '',
    }
    expect(await bash(kitStep, { ...base, PLATFORM: 'mobile', NOTES: '- x' })).toEqual({
      code: 0,
      out: 'release mobile --track=beta --yes --notes=- x',
    })
    expect(await bash(kitStep, { ...base, PLATFORM: 'ios', BUILD: '7' })).toEqual({
      code: 0,
      out: 'release ios --track=beta --yes --build=7',
    })
  })

  test('actionlint is clean when it is installed', async () => {
    const bin = Bun.which('actionlint')
    if (bin === null) {
      console.warn('actionlint not installed: skipped')
      return
    }
    const proc = Bun.spawn([bin, FILE], { stdout: 'pipe', stderr: 'pipe' })
    const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())
    expect({ code: await proc.exited, out }).toEqual({ code: 0, out: '' })
  })
})
