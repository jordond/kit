import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** The reusable pr-accept workflow: parses, takes the documented inputs, pins every action, and keeps events out of scripts. It cannot run here. */

const FILE = join(resolve(import.meta.dir, '../..'), '.github/workflows/pr-accept.yml')
const text = readFileSync(FILE, 'utf8')
type Step = {
  uses?: string
  run?: string
  name?: string
  env?: Record<string, string>
  with?: Record<string, string>
}
interface Job {
  if: string
  environment?: string
  permissions: Record<string, string>
  concurrency: { group: string; 'cancel-in-progress': boolean }
  steps: Step[]
}
const doc = Bun.YAML.parse(text) as {
  on: {
    workflow_call: {
      inputs: Record<string, { type: string; required: boolean; default?: unknown }>
      secrets: Record<string, { required: boolean }>
    }
  }
  permissions: Record<string, string>
  jobs: Record<string, Job>
}

describe('pr-accept.yml', () => {
  test('is a workflow_call with the documented inputs and defaults', () => {
    const inputs = doc.on.workflow_call.inputs
    expect(Object.keys(inputs).sort()).toEqual(
      [
        'artifact',
        'bun-version',
        'dir',
        'environment',
        'name',
        'pattern',
        'replace',
        'runner',
        'title',
        'workflow',
      ].sort(),
    )
    expect(inputs.name).toMatchObject({ required: true, type: 'string' })
    expect(inputs.dir).toMatchObject({ required: true, type: 'string' })
    expect(inputs.replace).toMatchObject({ type: 'boolean', default: false })
    expect(inputs.environment?.default).toBe('ci-commit')
    expect(inputs.runner?.default).toBe('ubuntu-latest')
    expect(inputs.pattern?.default).toBe('^[A-Za-z0-9][A-Za-z0-9._/-]*$')
    expect(inputs['bun-version']?.default).toBe('1.3.14')
  })

  test('both App secrets are optional, and the workflow reads contents only by default', () => {
    expect(doc.on.workflow_call.secrets).toEqual({
      CI_APP_ID: { required: false },
      CI_APP_PRIVATE_KEY_BASE64: { required: false },
    })
    expect(doc.permissions).toEqual({ contents: 'read' })
  })

  test('two jobs; only apply has an environment, and only apply sees the secrets', () => {
    expect(Object.keys(doc.jobs)).toEqual(['comment', 'apply'])
    expect(doc.jobs.comment!.environment).toBeUndefined()
    expect(doc.jobs.apply!.environment).toBe('${{ inputs.environment }}')
    const commentText = JSON.stringify(doc.jobs.comment)
    expect(commentText).not.toContain('secrets.')
    const secretSteps = doc.jobs.apply!.steps.filter((s) => JSON.stringify(s).includes('secrets.'))
    expect(secretSteps.map((s) => s.name)).toEqual(['kit accept apply'])
  })

  test('the job conditions name the marker and the right event', () => {
    const comment = doc.jobs.comment!.if
    expect(comment).toContain("github.event_name == 'workflow_run'")
    expect(comment).toContain("github.event.workflow_run.event == 'pull_request'")
    expect(comment).toContain("github.event.workflow_run.event == 'workflow_dispatch'")
    expect(comment).toContain('github.event.workflow_run.head_repository.full_name == github.repository')
    const apply = doc.jobs.apply!.if
    expect(apply).toContain("github.event_name == 'issue_comment'")
    expect(apply).toContain('github.event.issue.pull_request')
    expect(apply).toContain("github.event.comment.user.login == 'github-actions[bot]'")
    expect(apply).toContain("github.actor != 'github-actions[bot]'")
    expect(apply).toContain("format('<!-- kit-accept:{0} -->', inputs.name)")
    expect(apply).toContain("'- [x] **Accept'")
  })

  test('permissions, concurrency and the commands each job runs', () => {
    for (const job of Object.values(doc.jobs)) {
      expect(job.permissions).toEqual({ contents: 'read', actions: 'read', 'pull-requests': 'write' })
      expect(job.concurrency['cancel-in-progress']).toBe(false)
      expect(job.concurrency.group).toBe(
        'pr-accept-${{ inputs.name }}-${{ github.event.issue.number || github.event.workflow_run.pull_requests[0].number || github.event.workflow_run.head_sha }}',
      )
    }
    const run = (job: string, name: string): string => doc.jobs[job]!.steps.find((s) => s.name === name)!.run!
    expect(run('comment', 'kit accept comment')).toContain('--run "$RUN_ID" --sha "$HEAD_SHA"')
    expect(run('apply', 'kit accept apply')).toContain(
      '--pr "$PR_NUMBER" --comment "$COMMENT_ID" --actor "$ACTOR"',
    )
  })

  test('both jobs check out only the default branch, without credentials, and never the PR', () => {
    for (const job of Object.values(doc.jobs)) {
      const checkout = job.steps.find((s) => s.uses?.startsWith('actions/checkout@'))!
      expect(checkout.with).toEqual({
        ref: '${{ github.event.repository.default_branch }}',
        'persist-credentials': false,
      } as never)
    }
    expect(text).not.toContain('refs/pull')
    expect(text).not.toContain('head_ref')
    expect(text).not.toContain('workflow_run.head_branch')
  })

  test('every action is pinned by a full SHA', () => {
    const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]!)
    expect(uses.length).toBe(4)
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/)
  })

  test('no github.event or input expression is interpolated into a script', () => {
    for (const job of Object.values(doc.jobs)) {
      for (const step of job.steps) {
        expect(step.run ?? '').not.toContain('${{')
        expect(step.run ?? '').not.toContain('github.event')
      }
    }
    // The values arrive through env: instead.
    expect(doc.jobs.apply!.steps.at(-1)!.env).toMatchObject({
      CI_APP_ID: '${{ secrets.CI_APP_ID }}',
      CI_APP_PRIVATE_KEY_BASE64: '${{ secrets.CI_APP_PRIVATE_KEY_BASE64 }}',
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
