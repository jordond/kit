import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boxLine, nameMarker, runMarker, staleBody } from '../../src/lib/accept/comment'
import { type Fixture, fixture } from '../helpers/fixture'

/**
 * `kit accept comment` and `kit accept apply` with a fake `gh`, real git and a local bare remote
 * (reached as `<GITHUB_SERVER_URL>/o/r.git`), and a fake GitHub API for the App token. Nothing here
 * talks to GitHub: the real `gh` output shapes and the real credential exchange are untested.
 */

const REPO = 'o/r'
const TOKEN = 'ghs_APPTOKEN_never_in_output'
const READ_TOKEN = 'ghp_READTOKEN_never_in_output'
const TITLE = 'Generated code'
const RUN = '900'

let fx: Fixture
let root: string // server dir, work repo, state for the fake gh
let state: string
let bare: string
let work: string
let sha = ''
let api: ReturnType<typeof Bun.serve>
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString()

const FAKE_GH = `
S="$FAKE_DIR"
method=GET; body=; path=
prev=
for a in "$@"; do
  case "$prev" in -X) method="$a";; esac
  case "$a" in body=*) body="\${a#body=}";; repos/*) path="$a";; esac
  prev="$a"
done
echo "$*" >> "$S/gh.log"
if [ "$1" = run ]; then
  for a in "$@"; do case "$a" in --dir=*) dest="\${a#--dir=}";; esac; done
  cp -R "$S/artifact/." "$dest/"
  exit 0
fi
case "$path" in
  *"/commits/"*"/pulls"*) cat "$S/prs.jsonl";;
  *"/collaborators/"*"/permission"*) cat "$S/permission.json";;
  *"/actions/runs/"*"/artifacts"*) cat "$S/artifacts.json";;
  *"/actions/runs/"*) cat "$S/run.json";;
  *"/issues/comments/"*)
    if [ "$method" = PATCH ]; then printf '%s\\n=====\\n' "$body" >> "$S/patches.log"; else cat "$S/comment.json"; fi;;
  *"/issues/"*"/comments"*)
    if [ "$method" = POST ]; then printf '%s' "$body" > "$S/posted.txt"; else cat "$S/comments.jsonl"; fi;;
  *"/pulls/"*) cat "$S/pr.json";;
  *"/branches/"*) [ -f "$S/branch.fail" ] && { echo "HTTP 404" >&2; exit 1; }; cat "$S/branch.json";;
  "repos/o/r") cat "$S/repo.json";;
  *) echo "fake gh: unexpected $*" >&2; exit 9;;
esac
`

const sh = (cwd: string, ...cmd: string[]): string => {
  const p = Bun.spawnSync(cmd, {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  if (p.exitCode !== 0) throw new Error(`${cmd.join(' ')}: ${p.stderr.toString()}`)
  return p.stdout.toString().trim()
}
const git = (cwd: string, ...args: string[]) =>
  sh(cwd, 'git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args)
const put = (base: string, rel: string, text: string) => {
  mkdirSync(join(base, rel, '..'), { recursive: true })
  writeFileSync(join(base, rel), text)
}
const setState = (name: string, value: unknown) =>
  writeFileSync(join(state, name), typeof value === 'string' ? value : JSON.stringify(value))

const prJson = (over: Record<string, unknown> = {}) => ({
  number: 5,
  state: 'open',
  head: { sha, ref: 'feature', repo: { full_name: REPO } },
  base: { repo: { full_name: REPO } },
  ...over,
})
const runJson = (over: Record<string, unknown> = {}) => ({
  head_sha: sha,
  head_branch: 'feature',
  event: 'pull_request',
  path: '.github/workflows/ci.yml',
  head_repository: { full_name: REPO },
  ...over,
})
const tickedBody = (runSha = sha) =>
  staleBody({
    name: 'codegen',
    title: TITLE,
    sha: runSha,
    run: RUN,
    runUrl: 'u',
    files: [{ status: 'M', path: 'x' }],
  }).replace(boxLine(TITLE), boxLine(TITLE, true))

beforeEach(() => {
  fx = fixture('override', ['gh'])
  root = mkdtempSync(join(tmpdir(), 'kit-accept-e2e-'))
  state = join(root, 'state')
  mkdirSync(state)
  bare = join(root, 'server/o/r.git')
  work = join(root, 'work')
  mkdirSync(bare, { recursive: true })
  mkdirSync(work)
  sh(bare, 'git', 'init', '-q', '--bare', '-b', 'feature')
  git(work, 'init', '-q', '-b', 'feature')
  put(work, 'gen/old.txt', 'old\n')
  put(work, 'gen/keep.txt', 'keep\n')
  put(work, 'src/app.txt', 'app\n')
  // A hostile PR tree: attributes naming a filter, and a hooks directory.
  put(work, '.gitattributes', '* filter=evil\n')
  put(work, '.githooks/pre-commit', '#!/bin/sh\ntouch "$HOOK_MARK"\n')
  git(work, 'add', '-A')
  git(work, 'commit', '-q', '-m', 'init')
  sha = git(work, 'rev-parse', 'HEAD')
  git(work, 'push', '-q', bare, 'feature')

  // The artifact: gen/ with one changed, one unchanged and one new file; old.txt is gone.
  put(state, 'artifact/keep.txt', 'keep\n')
  put(state, 'artifact/new.txt', 'new\n')
  put(state, 'artifact/sub/changed.txt', 'changed\n')
  fx.script('gh', FAKE_GH)
  setState(
    'prs.jsonl',
    JSON.stringify({
      number: 5,
      state: 'open',
      head_sha: sha,
      head_ref: 'feature',
      head_repo: REPO,
      base_repo: REPO,
    }) + '\n',
  )
  setState('comments.jsonl', '')
  setState('artifacts.json', { artifacts: [{ name: 'codegen', expired: false }] })
  setState('permission.json', { permission: 'write' })
  setState('run.json', runJson())
  setState('pr.json', prJson())
  setState('repo.json', { default_branch: 'main' })
  setState('branch.json', { protected: false })
  setState('comment.json', {
    body: tickedBody(),
    user: { login: 'github-actions[bot]' },
    issue_url: `https://api.github.com/repos/${REPO}/issues/5`,
  })
  api = Bun.serve({
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url)
      if (pathname === `/repos/${REPO}/installation`) return Response.json({ id: 1 })
      if (pathname === '/app/installations/1/access_tokens')
        return Response.json({ token: TOKEN }, { status: 201 })
      return new Response('no', { status: 404 })
    },
  })
})
afterEach(() => {
  void api.stop(true)
  fx.cleanup()
  rmSync(root, { recursive: true, force: true })
})

const env = (extra: Record<string, string> = {}) => ({
  FAKE_DIR: state,
  GH_TOKEN: READ_TOKEN,
  GH_REPO: REPO,
  GITHUB_SERVER_URL: `file://${join(root, 'server')}`,
  GITHUB_RUN_ID: '777',
  GITHUB_API_URL: `http://127.0.0.1:${api.port}`,
  CI_APP_ID: '123',
  CI_APP_PRIVATE_KEY_BASE64: Buffer.from(privateKey).toString('base64'),
  ...extra,
})
const shared = ['--name', 'codegen', '--dir', 'gen', '--title', TITLE]
const comment = (...more: string[]) =>
  fx.kit(['accept', 'comment', ...shared, '--run', RUN, '--sha', sha, ...more], { env: env() })
const apply = (more: string[] = [], extra: Record<string, string> = {}) =>
  fx.kit(['accept', 'apply', ...shared, '--pr', '5', '--comment', '11', '--actor', 'octocat', ...more], {
    env: env(extra),
  })
const remoteHead = () => sh(bare, 'git', 'rev-parse', 'refs/heads/feature')
const patches = () =>
  existsSync(join(state, 'patches.log')) ? readFileSync(join(state, 'patches.log'), 'utf8') : ''
const noSecrets = (r: { stdout: string; stderr: string }) => {
  for (const text of [r.stdout, r.stderr]) {
    expect(text).not.toContain(TOKEN)
    expect(text).not.toContain(READ_TOKEN)
    expect(text).not.toContain('PRIVATE KEY')
    expect(text).not.toContain(Buffer.from(privateKey).toString('base64'))
  }
}

describe('kit accept comment', () => {
  test('posts the sticky comment with the files and the box; --json is one document', async () => {
    const r = await comment('--json')
    expect({ code: r.code, err: r.code === 0 ? '' : r.stderr }).toEqual({ code: 0, err: '' })
    const doc = JSON.parse(r.stdout) as { action: string; files: { status: string; path: string }[] }
    expect(doc.action).toBe('posted')
    expect(doc.files).toEqual([
      { status: 'A', path: 'gen/new.txt' },
      { status: 'A', path: 'gen/sub/changed.txt' },
    ])
    const posted = readFileSync(join(state, 'posted.txt'), 'utf8')
    expect(posted).toContain(nameMarker('codegen'))
    expect(posted).toContain(runMarker(sha, RUN))
    expect(posted).toContain('A gen/new.txt')
    expect(posted).toContain(boxLine(TITLE))
    noSecrets(r)
  })

  test('updates the existing comment instead of posting a second one', async () => {
    setState(
      'comments.jsonl',
      JSON.stringify({ id: 11, body: tickedBody(), user: 'github-actions[bot]' }) + '\n',
    )
    const r = await comment('--json')
    expect(JSON.parse(r.stdout).action).toBe('updated')
    expect(existsSync(join(state, 'posted.txt'))).toBe(false)
    expect(patches()).toContain('is out of date')
  })

  test('no artifact: says nothing without a comment, marks an existing one current', async () => {
    setState('artifacts.json', { artifacts: [] })
    expect(JSON.parse((await comment('--json')).stdout).action).toBe('none')
    setState(
      'comments.jsonl',
      JSON.stringify({ id: 11, body: tickedBody(), user: 'github-actions[bot]' }) + '\n',
    )
    expect(JSON.parse((await comment('--json')).stdout).action).toBe('current')
    expect(patches()).toContain('is up to date')
  })

  test('no open same-repo PR with that head: exits 0 and does nothing', async () => {
    setState(
      'prs.jsonl',
      JSON.stringify({
        number: 5,
        state: 'open',
        head_sha: sha,
        head_ref: 'f',
        head_repo: 'fork/r',
        base_repo: REPO,
      }) + '\n',
    )
    const r = await comment('--json')
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).action).toBe('none')
    expect(existsSync(join(state, 'posted.txt'))).toBe(false)
  })

  test('an artifact that already matches the branch posts the merged-only body', async () => {
    rmSync(join(state, 'artifact'), { recursive: true })
    put(state, 'artifact/old.txt', 'old\n')
    put(state, 'artifact/keep.txt', 'keep\n')
    const r = await comment('--json', '--replace')
    expect(JSON.parse(r.stdout).action).toBe('posted')
    expect(readFileSync(join(state, 'posted.txt'), 'utf8')).toContain(
      'differs only when merged with the base',
    )
  })

  test('a symlink in the artifact fails the run and posts nothing', async () => {
    symlinkSync('/etc/hostname', join(state, 'artifact/evil'))
    const r = await comment()
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('not a regular file')
    expect(existsSync(join(state, 'posted.txt'))).toBe(false)
  })
})

describe('kit accept apply', () => {
  test('pushes one commit that touches only files under dir, as github-actions[bot]', async () => {
    const r = await apply(['--json'])
    expect({ code: r.code, err: r.code === 0 ? '' : r.stderr }).toEqual({ code: 0, err: '' })
    const doc = JSON.parse(r.stdout) as { commit: string; branch: string }
    expect(doc.branch).toBe('feature')
    expect(remoteHead()).toBe(doc.commit)
    expect(sh(bare, 'git', 'rev-list', '--count', `${sha}..feature`)).toBe('1')
    expect(sh(bare, 'git', 'rev-parse', 'feature~1')).toBe(sha)
    const changed = sh(bare, 'git', 'diff', '--name-only', sha, 'feature').split('\n')
    expect(changed).toEqual(['gen/new.txt', 'gen/sub/changed.txt'])
    expect(sh(bare, 'git', 'log', '-1', '--format=%an|%s|%b', 'feature')).toBe(
      `github-actions[bot]|Accept ${TITLE}|Written by CI run ${RUN}, accepted by octocat in #5.`,
    )
    expect(sh(bare, 'git', 'show', 'feature:src/app.txt')).toBe('app')
    expect(patches()).toContain('Accepting **Generated code**')
    noSecrets(r)
  })

  test('the token appears only in the ::add-mask:: line, and only on Actions', async () => {
    const r = await apply([], { GITHUB_ACTIONS: 'true' })
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
    const hits = r.stderr.split('\n').filter((l) => l.includes(TOKEN))
    expect(hits).toEqual([`::add-mask::${TOKEN}`])
    expect(r.stdout + r.stderr.replace(`::add-mask::${TOKEN}`, '')).not.toContain(TOKEN)
  })

  test('without replace a removed file stays; a dry run with replace lists its deletion', async () => {
    const kept = await apply()
    expect(kept.code).toBe(0)
    expect(sh(bare, 'git', 'show', 'feature:gen/old.txt')).toBe('old')

    // A second run, from the original head, with --replace.
    const again = await fx.kit(
      [
        'accept',
        'apply',
        ...shared,
        '--replace',
        '--pr',
        '5',
        '--comment',
        '11',
        '--actor',
        'octocat',
        '--dry-run',
        '--json',
      ],
      { env: env() },
    )
    expect(again.code).toBe(0)
    const files = (JSON.parse(again.stdout) as { files: { status: string; path: string }[] }).files
    expect(files).toContainEqual({ status: 'D', path: 'gen/old.txt' })
  })

  test('with --replace the commit removes the file', async () => {
    const r = await apply(['--replace'])
    expect(r.code).toBe(0)
    expect(sh(bare, 'git', 'ls-tree', '-r', '--name-only', 'feature', 'gen')).toBe(
      'gen/keep.txt\ngen/new.txt\ngen/sub/changed.txt',
    )
  })

  test('the branch moved: it fails, pushes nothing and restores the box with the failure link', async () => {
    put(work, 'src/other.txt', 'x\n')
    git(work, 'add', '-A')
    git(work, 'commit', '-q', '-m', 'moved')
    git(work, 'push', '-q', bare, 'feature')
    const moved = remoteHead()
    const r = await apply()
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('moved while accepting')
    expect(remoteHead()).toBe(moved)
    const log = patches()
    expect(log).toContain('Accepting **Generated code**')
    const last = log.split('=====\n').filter(Boolean).at(-1)!
    expect(last).toContain(boxLine(TITLE))
    expect(last).toContain('Last accept failed: [run](file://')
    expect(last).toContain('/actions/runs/777')
    noSecrets(r)
  })

  test('a read-only actor is refused before anything is touched', async () => {
    setState('permission.json', { permission: 'read' })
    const r = await apply()
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('does not have write access')
    expect(remoteHead()).toBe(sha)
    expect(patches()).toBe('')
  })

  test('a fork PR is refused', async () => {
    setState('pr.json', prJson({ head: { sha, ref: 'feature', repo: { full_name: 'fork/r' } } }))
    const r = await apply()
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('fork')
    expect(remoteHead()).toBe(sha)
    expect(patches()).toBe('')
  })

  test('a comment for an older head, or a run of another sha, is refused', async () => {
    setState('comment.json', {
      body: tickedBody('b'.repeat(40)),
      user: { login: 'github-actions[bot]' },
      issue_url: `https://api.github.com/repos/${REPO}/issues/5`,
    })
    expect((await apply()).stderr).toContain('the branch is at')
    setState('comment.json', {
      body: tickedBody(),
      user: { login: 'github-actions[bot]' },
      issue_url: `https://api.github.com/repos/${REPO}/issues/5`,
    })
    setState('run.json', runJson({ head_sha: 'c'.repeat(40) }))
    expect((await apply()).stderr).toContain(`run ${RUN} ran`)
    setState('run.json', runJson({ head_repository: { full_name: 'fork/r' } }))
    expect((await apply()).stderr).toContain('is not from')
    expect(remoteHead()).toBe(sha)
  })

  test('a comment not written by the bot, or with an unticked box, is refused', async () => {
    setState('comment.json', {
      body: tickedBody(),
      user: { login: 'mallory' },
      issue_url: `https://api.github.com/repos/${REPO}/issues/5`,
    })
    expect((await apply()).stderr).toContain('not written by github-actions[bot]')
    setState('comment.json', {
      body: tickedBody().replace(boxLine(TITLE, true), boxLine(TITLE)),
      user: { login: 'github-actions[bot]' },
      issue_url: `https://api.github.com/repos/${REPO}/issues/5`,
    })
    expect((await apply()).stderr).toContain('not ticked')
  })

  const lastPatch = () => patches().split('=====\n').filter(Boolean).at(-1) ?? ''

  test('a head on the default branch is refused, nothing pushed, box restored', async () => {
    setState('repo.json', { default_branch: 'feature' })
    const r = await apply()
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('feature is the default branch')
    expect(remoteHead()).toBe(sha)
    expect(lastPatch()).toContain('Last accept failed')
  })

  test('a protected branch is refused, and so is one whose lookup fails', async () => {
    setState('branch.json', { protected: true })
    const r = await apply()
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('feature is protected')
    expect(remoteHead()).toBe(sha)
    expect(lastPatch()).toContain('Last accept failed')
    writeFileSync(join(state, 'branch.fail'), '')
    const r2 = await apply()
    expect(r2.code).toBe(1)
    expect(r2.stderr).toContain('could not read branch feature')
    expect(remoteHead()).toBe(sha)
  })

  test('a run of another event, branch or workflow file is refused by apply and by comment', async () => {
    setState('run.json', runJson({ event: 'push' }))
    const push = await apply()
    expect(push.code).toBe(4)
    expect(push.stderr).toContain('event is push')
    expect(remoteHead()).toBe(sha)
    expect((JSON.parse((await comment('--json')).stdout) as { action: string }).action).toBe('none')
    expect(existsSync(join(state, 'posted.txt'))).toBe(false)

    setState('run.json', runJson({ head_branch: 'other' }))
    expect((await apply()).stderr).toContain('not feature')

    setState('run.json', runJson({ path: '.github/workflows/other.yml@refs/heads/main' }))
    const wf = await apply(['--workflow', 'ci.yml'])
    expect(wf.code).toBe(4)
    expect(wf.stderr).toContain('not ci.yml')
    expect(remoteHead()).toBe(sha)
    const cw = await comment('--json', '--workflow', 'ci.yml')
    expect((JSON.parse(cw.stdout) as { action: string }).action).toBe('none')
    // The matching file, with the ref suffix GitHub adds, passes.
    setState('run.json', runJson({ path: '.github/workflows/ci.yml@refs/heads/main' }))
    expect((await apply(['--workflow', 'ci.yml'])).code).toBe(0)
  })

  test('a hostile artifact path fails and restores the box', async () => {
    put(state, 'artifact/.gitattributes', '* filter=evil\n')
    const r = await apply()
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('.git')
    expect(remoteHead()).toBe(sha)
    expect(patches()).toContain('Last accept failed')
  })

  test('nothing staged fails', async () => {
    rmSync(join(state, 'artifact'), { recursive: true })
    put(state, 'artifact/keep.txt', 'keep\n')
    const r = await apply()
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('nothing to accept')
  })

  test('no App secrets: exits 3 before touching the comment', async () => {
    const r = await apply([], { CI_APP_ID: '', CI_APP_PRIVATE_KEY_BASE64: '' })
    expect(r.code).toBe(3)
    expect(patches()).toBe('')
  })

  test('an App error never carries the key', async () => {
    const r = await apply([], { CI_APP_PRIVATE_KEY_BASE64: Buffer.from('junk').toString('base64') })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('not a usable RSA private key')
    expect(remoteHead()).toBe(sha)
    expect(r.stderr).not.toContain('junk')
  })

  test('no hook or filter from the PR tree or the runner git config runs', async () => {
    const mark = join(root, 'mark')
    const hooks = join(root, 'hooks')
    for (const h of [
      'pre-commit',
      'pre-push',
      'post-checkout',
      'post-commit',
      'commit-msg',
      'prepare-commit-msg',
    ]) {
      put(hooks, h, `#!/bin/sh\ntouch "${mark}"\n`)
      Bun.spawnSync(['chmod', '+x', join(hooks, h)])
    }
    const gitconfig = join(root, 'gitconfig')
    writeFileSync(
      gitconfig,
      `[core]\n\thooksPath = ${hooks}\n[filter "evil"]\n\tclean = touch ${mark}\n\tsmudge = touch ${mark}\n[commit]\n\tgpgsign = true\n`,
    )
    const r = await apply([], { GIT_CONFIG_GLOBAL: gitconfig, HOOK_MARK: mark })
    expect({ code: r.code, err: r.code === 0 ? '' : r.stderr }).toEqual({ code: 0, err: '' })
    expect(existsSync(mark)).toBe(false)
  })

  test('the push is never forced and the credential helper reads only the env var', async () => {
    const src = readFileSync(join(import.meta.dir, '../../src/lib/accept/apply-flow.ts'), 'utf8')
    expect(src).not.toMatch(/--force|--force-with-lease|'\+HEAD/)
    const { credentialHelper } = await import('../../src/lib/accept/checkout')
    expect(credentialHelper('KIT_ACCEPT_TOKEN')).not.toContain(TOKEN)
    const p = Bun.spawnSync(
      [
        'git',
        '-c',
        'credential.helper=',
        '-c',
        `credential.helper=${credentialHelper('KIT_ACCEPT_TOKEN')}`,
        'credential',
        'fill',
      ],
      {
        stdin: new Blob(['protocol=https\nhost=github.com\n\n']),
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          KIT_ACCEPT_TOKEN: TOKEN,
        },
      },
    )
    expect(p.stdout.toString()).toContain(`password=${TOKEN}`)
  })
})
