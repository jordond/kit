import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** The reusable baseline-profile workflow: parses, takes the documented inputs, pins every action by SHA. It cannot run here. */

const FILE = join(resolve(import.meta.dir, '../..'), '.github/workflows/baseline-profile.yml')
const text = readFileSync(FILE, 'utf8')
type Step = {
  uses?: string
  run?: string
  name?: string
  with?: Record<string, unknown>
  env?: Record<string, string>
}
const doc = Bun.YAML.parse(text) as {
  on: {
    workflow_call: {
      inputs: Record<string, { type: string; required?: boolean; default?: unknown }>
      secrets: Record<string, { required?: boolean }>
    }
  }
  permissions: Record<string, string>
  concurrency: { group: string; 'cancel-in-progress': boolean }
  jobs: Record<string, { steps: Step[] }>
}

describe('baseline-profile.yml', () => {
  test('inputs, types and defaults', () => {
    const inputs = doc.on.workflow_call.inputs
    expect(Object.keys(inputs).sort()).toEqual(
      [
        'branch',
        'bun-version',
        'gradle-args',
        'java-version',
        'paths',
        'runs-on',
        'task',
        'timeout-minutes',
        'title',
      ].sort(),
    )
    expect(inputs.task).toMatchObject({ type: 'string', required: true })
    expect(inputs.paths).toMatchObject({ type: 'string', required: true })
    expect(inputs['gradle-args']?.default).toBe('')
    expect(inputs.branch?.default).toBe('chore/baseline-profile')
    expect(inputs.title?.default).toBe('chore: regenerate android baseline profile')
    expect(inputs['java-version']?.default).toBe('21')
    expect(inputs['bun-version']?.default).toBe('1.3.14')
    expect(inputs['runs-on']?.default).toBe('ubuntu-latest')
    expect(inputs['timeout-minutes']).toMatchObject({ type: 'number', default: 60 })
  })

  test('both secrets are optional; permissions and concurrency', () => {
    const secrets = doc.on.workflow_call.secrets
    expect(Object.keys(secrets).sort()).toEqual(['APP_DOTENV', 'PR_TOKEN'])
    for (const s of Object.values(secrets)) expect(s.required).toBe(false)
    expect(doc.permissions).toEqual({ contents: 'write', 'pull-requests': 'write' })
    expect(doc.concurrency['cancel-in-progress']).toBe(true)
  })

  test('one job that enables KVM and runs kit gradle', () => {
    expect(Object.keys(doc.jobs)).toEqual(['regenerate'])
    const runs = doc.jobs.regenerate!.steps.map((s) => s.run ?? '').join('\n')
    expect(runs).toContain('99-kvm4all.rules')
    expect(runs).toContain('kit" gradle "$TASK" "${extra[@]}"')
    expect(runs).toContain('git add -A -- "${paths[@]}"')
  })

  test('the write token reaches only the PR step', () => {
    const steps = doc.jobs.regenerate!.steps
    const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@'))!
    expect(checkout.with?.['persist-credentials']).toBe(false)
    expect(checkout.with).not.toHaveProperty('token')
    const holders = steps.filter((s) => JSON.stringify(s.env ?? {}).match(/PR_TOKEN|github\.token/))
    expect(holders.map((s) => s.name)).toEqual(['Open pull request'])
    expect(text.match(/PR_TOKEN \|\| github\.token/g)).toHaveLength(1)
  })

  test('every action is pinned by a full SHA, and no input is interpolated into a script', () => {
    const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]!)
    expect(uses.length).toBeGreaterThan(3)
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/)
    for (const step of doc.jobs.regenerate!.steps) expect(step.run ?? '').not.toContain('${{')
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
