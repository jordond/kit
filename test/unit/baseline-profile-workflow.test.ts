import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** The reusable baseline-profile workflow: its shape, its validation, and the pull-request job's script run against a local remote. */

const FILE = join(resolve(import.meta.dir, '../..'), '.github/workflows/baseline-profile.yml')
const text = readFileSync(FILE, 'utf8')
type Step = {
  uses?: string
  run?: string
  name?: string
  with?: Record<string, unknown>
  env?: Record<string, string>
}
type Job = {
  needs?: string
  if?: string
  'runs-on': string
  'timeout-minutes': string
  permissions: Record<string, string>
  concurrency: { group: string; 'cancel-in-progress': boolean }
  steps: Step[]
}
const doc = Bun.YAML.parse(text) as {
  on: {
    workflow_call: {
      inputs: Record<string, { type: string; required?: boolean; default?: unknown }>
      secrets: Record<string, { required?: boolean }>
    }
  }
  permissions: Record<string, string>
  jobs: Record<string, Job>
}
const regenerate = doc.jobs.regenerate!
const pr = doc.jobs['pull-request']!
const stepRun = (job: Job, name: string) => job.steps.find((s) => s.name === name)!.run!

const tmp = mkdtempSync(join(tmpdir(), 'kit-baseline-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const run = async (script: string, env: Record<string, string>, cwd?: string) => {
  const proc = Bun.spawn(['bash', '-e', '-o', 'pipefail', '-c', script], {
    cwd,
    env: { PATH: process.env.PATH ?? '', HOME: tmp, GIT_CONFIG_NOSYSTEM: '1', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())
  return { code: await proc.exited, out }
}

describe('baseline-profile.yml', () => {
  test('inputs, types and defaults', () => {
    const inputs = doc.on.workflow_call.inputs
    expect(Object.keys(inputs).sort()).toEqual(
      [
        'body',
        'branch',
        'bun-version',
        'gradle-args',
        'java-version',
        'labels',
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
    expect(inputs.body).toMatchObject({ type: 'string', default: '' })
    expect(inputs.labels).toMatchObject({ type: 'string', default: '' })
    expect(inputs['java-version']?.default).toBe('21')
    expect(inputs['bun-version']?.default).toBe('1.3.14')
    expect(inputs['runs-on']?.default).toBe('ubuntu-latest')
    expect(inputs['timeout-minutes']).toMatchObject({ type: 'number', default: 60 })
  })

  test('both secrets are optional', () => {
    const secrets = doc.on.workflow_call.secrets
    expect(Object.keys(secrets).sort()).toEqual(['APP_DOTENV', 'PR_TOKEN'])
    for (const s of Object.values(secrets)) expect(s.required).toBe(false)
  })

  test('two jobs: the build reads, only the pull-request job writes; empty runner and timeout fall back', () => {
    expect(Object.keys(doc.jobs)).toEqual(['regenerate', 'pull-request'])
    expect(doc.permissions).toEqual({ contents: 'read' })
    expect(regenerate.permissions).toEqual({ contents: 'read' })
    expect(pr.permissions).toEqual({ contents: 'write', 'pull-requests': 'write' })
    expect(pr.needs).toBe('regenerate')
    expect(pr.if).toBe("needs.regenerate.outputs.changed == 'true'")
    expect(regenerate['runs-on']).toBe("${{ inputs.runs-on || 'ubuntu-latest' }}")
    expect(regenerate['timeout-minutes']).toBe('${{ inputs.timeout-minutes || 60 }}')
    expect(regenerate.concurrency['cancel-in-progress']).toBe(true)
    expect(regenerate.concurrency.group).toContain('inputs.branch')
    expect(pr.concurrency['cancel-in-progress']).toBe(false)
    expect(pr.concurrency.group).not.toBe(regenerate.concurrency.group)
  })

  test('KVM, kit gradle and the patch in the build job; no install or build in the pull-request job', () => {
    const runs = regenerate.steps.map((s) => s.run ?? '').join('\n')
    expect(runs).toContain('99-kvm4all.rules')
    expect(runs).toContain('kit" gradle "$TASK" "${extra[@]}"')
    expect(runs).toContain('git add -A -- "${paths[@]}"')
    expect(runs).toContain('git diff --cached --binary')
    const prRuns = pr.steps.map((s) => s.run ?? '').join('\n')
    expect(prRuns).not.toMatch(/bun |kit |gradle/)
    expect(pr.steps.some((s) => s.uses?.includes('setup-'))).toBe(false)
    expect(prRuns).toContain('--no-verify')
    expect(prRuns).toContain('core.hooksPath=/dev/null')
  })

  test('the write token reaches only the last step of the pull-request job', () => {
    for (const job of [regenerate, pr]) {
      const checkout = job.steps.find((s) => s.uses?.startsWith('actions/checkout@'))!
      expect(checkout.with?.['persist-credentials']).toBe(false)
      expect(checkout.with).not.toHaveProperty('token')
    }
    const holders = Object.values(doc.jobs).flatMap((j) =>
      j.steps.filter((s) => /PR_TOKEN|github\.token/.test(JSON.stringify(s.env ?? {}))),
    )
    expect(holders.map((s) => s.name)).toEqual(['Push and open the pull request'])
    expect(pr.steps.at(-1)?.name).toBe('Push and open the pull request')
    expect(text.match(/PR_TOKEN \|\| github\.token/g)).toHaveLength(1)
  })

  test('every action is pinned by a full SHA, and no input is interpolated into a script', () => {
    const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]!)
    expect(uses.length).toBeGreaterThan(5)
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/)
    for (const job of Object.values(doc.jobs))
      for (const s of job.steps) expect(s.run ?? '').not.toContain('${{')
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

describe('baseline-profile.yml validation', () => {
  const validate = stepRun(regenerate, 'Validate inputs')
  const ok = {
    TASK: ':android:generateBaselineProfile',
    GRADLE_ARGS: '--no-daemon -Pfoo=bar',
    BRANCH: 'chore/baseline-profile',
    BASE: 'main',
    DEFAULT_BRANCH: 'main',
  }

  test('a normal call passes', async () => {
    expect((await run(validate, ok)).code).toBe(0)
  })

  test('a task cannot be a flag', async () => {
    for (const task of ['--help', '-x', ':a b', 'a;rm']) {
      expect((await run(validate, { ...ok, TASK: task })).code).toBe(2)
    }
  })

  test('gradle-args is one line', async () => {
    expect((await run(validate, { ...ok, GRADLE_ARGS: 'a\nb' })).code).toBe(2)
  })

  test('branch: not the default branch, not the run branch, a safe <segment>/<name> ref', async () => {
    expect((await run(validate, { ...ok, BRANCH: 'main', DEFAULT_BRANCH: 'main' })).code).toBe(2)
    expect((await run(validate, { ...ok, BRANCH: 'release/x', DEFAULT_BRANCH: 'release/x' })).code).toBe(2)
    expect((await run(validate, { ...ok, BRANCH: 'release/x', BASE: 'release/x' })).code).toBe(2)
    for (const branch of ['', 'master', '-x/y', 'a/../b', 'a//b', 'a/b/', 'a/b.lock', 'a b/c']) {
      expect((await run(validate, { ...ok, BRANCH: branch })).code).toBe(2)
    }
    expect((await run(validate, { ...ok, BRANCH: 'bot/android-profile' })).code).toBe(0)
  })
})

describe('baseline-profile.yml pull-request job against a local remote', () => {
  const apply = stepRun(pr, 'Apply and commit the patch')
  const push = stepRun(pr, 'Push and open the pull request')
  let n = 0

  /** A repo with `profile/a.txt` and `other/b.txt`, a bare remote, a patch of `changes`, and a fake gh. */
  const scenario = async (
    changes: Record<string, string>,
    prState = '',
    more: Record<string, string> = {},
  ) => {
    const root = join(tmp, `s${n++}`)
    const remote = join(root, 'remote.git')
    const work = join(root, 'work')
    const patchDir = join(root, 'patch')
    const bin = join(root, 'bin')
    const log = join(root, 'gh.log')
    mkdirSync(bin, { recursive: true })
    mkdirSync(patchDir, { recursive: true })
    writeFileSync(
      join(bin, 'gh'),
      '#!/usr/bin/env bash\necho "$*" >> "$GH_LOG"\nif [ "$1 $2" = "pr view" ]; then [ -n "${FAKE_PR_STATE:-}" ] && echo "$FAKE_PR_STATE" || exit 1; fi\nif [ "$1 $2" = "pr edit" ]; then exit "${FAKE_EDIT_CODE:-0}"; fi\nexit 0\n',
    )
    chmodSync(join(bin, 'gh'), 0o755)
    const ident = {
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    }
    const setup = [
      `git init -q --bare -b main "${remote}"`,
      `git clone -q "${remote}" "${work}" 2>/dev/null`,
      `cd "${work}"`,
      'git checkout -q -b main',
      'mkdir -p profile other && echo one > profile/a.txt && echo one > other/b.txt',
      'git add -A && git commit -q -m init && git push -q origin main',
      ...Object.entries(changes).map(
        ([f, c]) => `mkdir -p "$(dirname "${f}")" && printf '%s\\n' '${c}' > "${f}"`,
      ),
      `git add -A && git diff --cached --binary --no-renames > "${patchDir}/baseline-profile.patch"`,
      'git reset -q --hard && git clean -fdq',
    ].join('\n')
    const made = await run(setup, ident)
    expect(made.code).toBe(0)
    const common = { ...ident, PATH: `${bin}:${process.env.PATH ?? ''}`, GH_LOG: log, FAKE_PR_STATE: prState }
    const env = {
      ...common,
      PATHS: 'profile/\n',
      BRANCH: 'chore/baseline-profile',
      TITLE: 'chore: regenerate android baseline profile',
      PATCH_DIR: patchDir,
    }
    const pushEnv = {
      ...common,
      REPO: 'o/r',
      BRANCH: env.BRANCH,
      TITLE: env.TITLE,
      BASE: 'main',
      GH_TOKEN: 'secret',
      GITHUB_RUN_ID: '1',
      BODY: '',
      LABELS: '',
      ...more,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/o/r.git',
    }
    const git = async (args: string) => (await run(`git --git-dir="${remote}" ${args}`, ident)).out.trim()
    const ghLog = () => (Bun.file(log).size > 0 ? readFileSync(log, 'utf8') : '')
    return {
      work,
      remote,
      git,
      ghLog,
      apply: () => run(apply, env, work),
      push: () => run(push, pushEnv, work),
    }
  }

  test('a change inside paths: one commit with only those files, pushed, PR created', async () => {
    const s = await scenario({ 'profile/a.txt': 'two', 'profile/new.txt': 'n' })
    expect((await s.apply()).code).toBe(0)
    const pushed = await s.push()
    expect(pushed.code).toBe(0)
    expect(await s.git('rev-list --count main..chore/baseline-profile')).toBe('1')
    expect((await s.git('diff --name-only main chore/baseline-profile')).split('\n').sort()).toEqual([
      'profile/a.txt',
      'profile/new.txt',
    ])
    expect(await s.git('log -1 --format=%s chore/baseline-profile')).toBe(
      'chore: regenerate android baseline profile',
    )
    expect(s.ghLog().match(/^pr create /gm)).toHaveLength(1)
    expect(s.ghLog()).toContain('--base main --head chore/baseline-profile')
    expect(s.ghLog()).toContain('--body=Regenerated by the baseline-profile workflow (run 1).')
    expect(s.ghLog()).not.toContain('pr edit')
  })

  test('body and labels: the body replaces the default, labels are added after the create', async () => {
    const s = await scenario({ 'profile/a.txt': 'two' }, '', {
      BODY: '-- generated --',
      LABELS: 'android, baseline-profile\n automated \n',
    })
    expect((await s.apply()).code).toBe(0)
    expect((await s.push()).code).toBe(0)
    const lines = s.ghLog().trim().split('\n')
    expect(lines.at(-2)).toContain('--body=-- generated --')
    expect(lines.at(-1)).toBe(
      'pr edit chore/baseline-profile --repo o/r --add-label=android,baseline-profile,automated',
    )
  })

  test('a label the repo lacks is a warning; a reused pull request is labelled too', async () => {
    const s = await scenario({ 'profile/a.txt': 'two' }, 'OPEN', { LABELS: 'nope', FAKE_EDIT_CODE: '1' })
    expect((await s.apply()).code).toBe(0)
    const pushed = await s.push()
    expect(pushed.code).toBe(0)
    expect(pushed.out).toContain('::warning::could not add the labels (nope)')
    expect(s.ghLog()).not.toContain('pr create')
    expect(await s.git('rev-list --count main..chore/baseline-profile')).toBe('1')
  })

  test('a patch that touches a path outside paths fails and nothing is pushed', async () => {
    const s = await scenario({ 'profile/a.txt': 'two', 'other/b.txt': 'evil' })
    const applied = await s.apply()
    expect(applied.code).toBe(1)
    expect(applied.out).toContain("'other/b.txt'")
    expect(
      (await run(`git --git-dir="${s.remote}" rev-parse --verify -q refs/heads/chore/baseline-profile`, {}))
        .code,
    ).toBe(1)
    expect(s.ghLog()).toBe('')
  })

  test('an open pull request is reused: the branch is pushed, no second create', async () => {
    const s = await scenario({ 'profile/a.txt': 'two' }, 'OPEN')
    expect((await s.apply()).code).toBe(0)
    expect((await s.push()).code).toBe(0)
    expect(await s.git('rev-list --count main..chore/baseline-profile')).toBe('1')
    expect(s.ghLog()).toContain('pr view')
    expect(s.ghLog()).not.toContain('pr create')
  })
})
