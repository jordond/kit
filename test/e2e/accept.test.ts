import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_PATTERN, digestArtifact, listArtifact } from '../../src/lib/accept/apply'
import { boxLine, nameMarker, parseRunMarker, staleBody, type StagedFile } from '../../src/lib/accept/comment'
import { type Fixture, fixture } from '../helpers/fixture'

/**
 * `kit accept comment` and `kit accept apply` with a fake `gh` and a fake `git` wrapper (both record
 * their arguments and environment; the wrapper runs the real git), a local bare remote (reached as
 * `<GITHUB_SERVER_URL>/o/r.git`) and a fake GitHub API for the App token. Nothing here talks to
 * GitHub: the real `gh` output shapes and the real credential exchange are untested.
 */

const REPO = 'o/r'
const TOKEN = 'ghs_APPTOKEN_never_in_output'
const READ_TOKEN = 'ghp_READTOKEN_never_in_output'
const TITLE = 'Generated code'
const RUN = '900'
const ART_ID = 77
const REAL_GIT = Bun.which('git')!

let fx: Fixture
let root: string // server dir, work repo, state for the fakes
let state: string
let bare: string
let work: string
let sha = ''
let api: ReturnType<typeof Bun.serve>
let revoked: string[] = []
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString()
const KEY_B64 = Buffer.from(privateKey).toString('base64')

const RECORD = `{ printf 'CALL %s %s\\n' "$WHO" "$(printf '%s' "$*" | tr '\\n' ' ')"; env | grep -E '^(CI_APP_|GH_TOKEN|GITHUB_TOKEN|KIT_ACCEPT_)'; echo END; } >> "$S/env.log"`

const FAKE_GH = `
S="$FAKE_DIR"; WHO=gh
${RECORD}
method=GET; body=; path=
prev=
for a in "$@"; do
  case "$prev" in -X) method="$a";; esac
  case "$a" in body=*) body="\${a#body=}";; repos/*) path="$a";; esac
  prev="$a"
done
if [ "$1" = run ]; then
  for a in "$@"; do case "$a" in --dir=*) dest="\${a#--dir=}";; esac; done
  cp -R "$S/artifact/." "$dest/"
  exit 0
fi
case "$path" in
  *"/commits/"*"/pulls"*) cat "$S/prs.jsonl";;
  *"/collaborators/"*"/permission"*) cat "$S/permission.json";;
  *"/actions/runs/"*"/artifacts"*) [ -f "$S/artifacts.fail" ] && { echo "HTTP 502" >&2; exit 1; }; cat "$S/artifacts.json";;
  *"/actions/runs/"*) cat "$S/run.json";;
  *"/issues/comments/"*)
    if [ "$method" = PATCH ]; then printf '%s\\n=====\\n' "$body" >> "$S/patches.log"
    else
      n=$(cat "$S/gets" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$S/gets"
      if [ -f "$S/swap.json" ] && [ "$n" -gt "$(cat "$S/swap.after")" ]; then cat "$S/swap.json"; else cat "$S/comment.json"; fi
    fi;;
  *"/issues/"*"/comments"*)
    if [ "$method" = POST ]; then printf '%s' "$body" > "$S/posted.txt"; else cat "$S/comments.jsonl"; fi;;
  *"/pulls/"*) cat "$S/pr.json";;
  *"/branches/"*) [ -f "$S/branch.fail" ] && { echo "HTTP 404" >&2; exit 1; }; cat "$S/branch.json";;
  "repos/o/r") cat "$S/repo.json";;
  *) echo "fake gh: unexpected $*" >&2; exit 9;;
esac
`

const FAKE_GIT = `
S="$FAKE_DIR"; WHO=git
${RECORD}
case " $* " in *" commit "*) [ -f "$S/leak.commit" ] && { cat "$S/leak.commit" >&2; exit 1; };; esac
case " $* " in *" push "*) [ -f "$S/leak.push" ] && { cat "$S/leak.push" >&2; exit 1; };; esac
"${REAL_GIT}" "$@"; rc=$?
case " $* " in *" ls-remote "*) [ -f "$S/after-lsremote.sh" ] && sh "$S/after-lsremote.sh";; esac
exit $rc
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

const NEW_FILES: StagedFile[] = [
  { status: 'A', path: 'gen/new.txt' },
  { status: 'A', path: 'gen/sub/changed.txt' },
]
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
  conclusion: 'failure',
  path: '.github/workflows/ci.yml',
  head_repository: { full_name: REPO },
  ...over,
})
const treeDigest = () => digestArtifact(listArtifact(join(state, 'artifact'), new RegExp(DEFAULT_PATTERN)))
/** The comment `kit accept comment` would have written for the artifact as it is now, with the box ticked. */
const tickedBody = (o: { sha?: string; files?: StagedFile[]; digest?: string; artifact?: string } = {}) =>
  staleBody({
    name: 'codegen',
    title: TITLE,
    sha: o.sha ?? sha,
    run: RUN,
    artifact: o.artifact ?? String(ART_ID),
    digest: o.digest ?? treeDigest(),
    runUrl: 'u',
    files: o.files ?? NEW_FILES,
  }).replace(boxLine(TITLE), boxLine(TITLE, true))
const seedComment = (body = tickedBody(), over: Record<string, unknown> = {}) =>
  setState('comment.json', {
    body,
    user: { login: 'github-actions[bot]' },
    issue_url: `https://api.github.com/repos/${REPO}/issues/5`,
    ...over,
  })
const seed = () => {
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
  setState('artifacts.json', { artifacts: [{ id: ART_ID, name: 'codegen', expired: false }] })
  setState('permission.json', { permission: 'write' })
  setState('run.json', runJson())
  setState('pr.json', prJson())
  setState('repo.json', { default_branch: 'main' })
  setState('branch.json', { protected: false })
  seedComment()
}
/** Commit a change to the PR branch, push it, and point the fakes at the new head. */
const advance = (change: () => void, addAll = true) => {
  change()
  if (addAll) git(work, 'add', '-A')
  git(work, 'commit', '-q', '-m', 'more')
  git(work, 'push', '-q', bare, 'feature')
  sha = git(work, 'rev-parse', 'HEAD')
  seed()
}

beforeEach(() => {
  fx = fixture('override', ['gh'])
  root = mkdtempSync(join(tmpdir(), 'kit-accept-e2e-'))
  state = join(root, 'state')
  mkdirSync(state)
  revoked = []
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
  fx.script('git', FAKE_GIT)
  seed()
  api = Bun.serve({
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url)
      if (pathname === `/repos/${REPO}/installation`) return Response.json({ id: 1 })
      if (pathname === '/app/installations/1/access_tokens')
        return Response.json({ token: TOKEN }, { status: 201 })
      if (req.method === 'DELETE' && pathname === '/installation/token') {
        revoked.push(req.headers.get('authorization') ?? '')
        return new Response(null, { status: 204 })
      }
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
  CI_APP_PRIVATE_KEY_BASE64: KEY_B64,
  ...extra,
})
const shared = ['--name', 'codegen', '--dir', 'gen', '--title', TITLE]
const comment = (...more: string[]) =>
  fx.kit(['accept', 'comment', ...shared, '--run', RUN, '--sha', sha, ...more], { env: env() })
const apply = (more: string[] = [], extra: Record<string, string> = {}) =>
  fx.kit(['accept', 'apply', ...shared, '--pr', '5', '--comment', '11', '--actor', 'octocat', ...more], {
    env: env(extra),
  })
/** Run `kit accept comment` and tick the box of the comment it posts: the comment a real tick would act on. */
const seedFromComment = async (...flags: string[]) => {
  rmSync(join(state, 'posted.txt'), { force: true })
  const r = await comment(...flags)
  expect(r.code).toBe(0)
  seedComment(readFileSync(join(state, 'posted.txt'), 'utf8').replace(boxLine(TITLE), boxLine(TITLE, true)))
}
const remoteHead = () => sh(bare, 'git', 'rev-parse', 'refs/heads/feature')
const patches = () =>
  existsSync(join(state, 'patches.log')) ? readFileSync(join(state, 'patches.log'), 'utf8') : ''
const lastPatch = () => patches().split('=====\n').filter(Boolean).at(-1) ?? ''
const noSecrets = (r: { stdout: string; stderr: string }) => {
  for (const text of [r.stdout, r.stderr]) {
    expect(text).not.toContain(TOKEN)
    expect(text).not.toContain(READ_TOKEN)
    expect(text).not.toContain('PRIVATE KEY')
    expect(text).not.toContain(KEY_B64)
  }
}
interface Call {
  who: string
  argv: string
  env: string[]
}
/** What the fake gh and git recorded: argv and the secret-bearing environment of each call. */
const calls = (): Call[] => {
  const file = join(state, 'env.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('END\n')
    .filter((b) => b.trim() !== '')
    .map((b) => {
      const [head, ...rest] = b.split('\n').filter(Boolean)
      const [, who, ...argv] = head!.split(' ')
      return { who: who!, argv: argv.join(' '), env: rest }
    })
}
const refused = (r: { code: number; stderr: string }, code: number, text: string) => {
  expect(r.stderr).toContain(text)
  expect(r.code).toBe(code)
}

describe('kit accept comment', () => {
  test('posts the sticky comment with the files, the box and the artifact it showed; --json is one document', async () => {
    const r = await comment('--json')
    expect({ code: r.code, err: r.code === 0 ? '' : r.stderr }).toEqual({ code: 0, err: '' })
    const doc = JSON.parse(r.stdout) as { action: string; files: { status: string; path: string }[] }
    expect(doc.action).toBe('posted')
    expect(doc.files).toEqual(NEW_FILES)
    const posted = readFileSync(join(state, 'posted.txt'), 'utf8')
    expect(posted).toContain(nameMarker('codegen'))
    expect(parseRunMarker(posted)).toEqual({
      sha,
      run: RUN,
      artifact: String(ART_ID),
      digest: treeDigest(),
    })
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

  test('a failed run WITH the artifact is the normal stale case: the comment is posted', async () => {
    setState('run.json', runJson({ conclusion: 'failure' }))
    expect(JSON.parse((await comment('--json')).stdout).action).toBe('posted')
    rmSync(join(state, 'posted.txt'))
    setState('run.json', runJson({ conclusion: 'cancelled' }))
    expect(JSON.parse((await comment('--json')).stdout).action).toBe('posted')
  })

  test('no artifact: nothing without a comment; a successful run marks the comment current', async () => {
    setState('artifacts.json', { artifacts: [] })
    setState('run.json', runJson({ conclusion: 'success' }))
    expect(JSON.parse((await comment('--json')).stdout).action).toBe('none')
    setState(
      'comments.jsonl',
      JSON.stringify({ id: 11, body: tickedBody(), user: 'github-actions[bot]' }) + '\n',
    )
    expect(JSON.parse((await comment('--json')).stdout).action).toBe('current')
    expect(patches()).toContain('is up to date')
  })

  test('no artifact from a failed, cancelled or unfinished run leaves an existing comment as it is', async () => {
    setState('artifacts.json', { artifacts: [] })
    setState(
      'comments.jsonl',
      JSON.stringify({ id: 11, body: tickedBody(), user: 'github-actions[bot]' }) + '\n',
    )
    for (const conclusion of ['failure', 'cancelled', 'timed_out', null]) {
      setState('run.json', runJson({ conclusion }))
      const r = await comment('--json')
      expect({ code: r.code, action: JSON.parse(r.stdout).action }).toEqual({ code: 0, action: 'none' })
    }
    expect(patches()).toBe('')
  })

  test('an artifact of another name counts as none', async () => {
    setState('artifacts.json', { artifacts: [{ id: ART_ID, name: 'other', expired: false }] })
    setState('run.json', runJson({ conclusion: 'failure' }))
    expect(JSON.parse((await comment('--json')).stdout).action).toBe('none')
    expect(existsSync(join(state, 'posted.txt'))).toBe(false)
  })

  test('an expired artifact counts as none', async () => {
    setState('artifacts.json', { artifacts: [{ id: ART_ID, name: 'codegen', expired: true }] })
    setState(
      'comments.jsonl',
      JSON.stringify({ id: 11, body: tickedBody(), user: 'github-actions[bot]' }) + '\n',
    )
    setState('run.json', runJson({ conclusion: 'failure' }))
    expect(JSON.parse((await comment('--json')).stdout).action).toBe('none')
    expect(patches()).toBe('')
  })

  test('no open same-repo PR with that head: exits 0 and does nothing', async () => {
    for (const over of [
      { head_repo: 'fork/r' },
      { base_repo: 'fork/r' },
      { state: 'closed' },
      { head_sha: 'f'.repeat(40) },
    ]) {
      setState(
        'prs.jsonl',
        JSON.stringify({
          number: 5,
          state: 'open',
          head_sha: sha,
          head_ref: 'feature',
          head_repo: REPO,
          base_repo: REPO,
          ...over,
        }) + '\n',
      )
      const r = await comment('--json')
      expect(r.code).toBe(0)
      expect(JSON.parse(r.stdout).action).toBe('none')
    }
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

  test('a run of another event, branch or workflow file posts nothing', async () => {
    setState('run.json', runJson({ event: 'push' }))
    expect(JSON.parse((await comment('--json')).stdout).action).toBe('none')
    setState('run.json', runJson({ path: '.github/workflows/other.yml@refs/heads/main' }))
    expect(JSON.parse((await comment('--json', '--workflow', 'ci.yml')).stdout).action).toBe('none')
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

  test('secrets reach only the children that need them: no App secret anywhere, GH_TOKEN only in gh, the token only in the push', async () => {
    const r = await apply()
    expect(r.code).toBe(0)
    const all = calls()
    expect(all.some((c) => c.who === 'gh')).toBe(true)
    expect(all.some((c) => c.who === 'git')).toBe(true)
    for (const c of all) {
      const text = c.env.join('\n')
      expect(text).not.toContain('CI_APP_')
      expect(text).not.toContain(KEY_B64)
      expect(text).not.toContain('GITHUB_TOKEN')
      if (c.who === 'git') expect(text).not.toContain('GH_TOKEN')
      if (c.who === 'gh') expect(c.env).toEqual([`GH_TOKEN=${READ_TOKEN}`])
      expect(c.argv).not.toContain(TOKEN)
      expect(c.argv).not.toContain(READ_TOKEN)
    }
    const gits = all.filter((c) => c.who === 'git')
    for (const c of gits) {
      const sub = c.argv.match(/ (fetch|ls-remote|push|init|checkout|rm|add|diff|commit|rev-parse) /)?.[1]
      if (sub === 'fetch' || sub === 'ls-remote')
        expect(c.env).toEqual([`KIT_ACCEPT_READ_TOKEN=${READ_TOKEN}`])
      else if (sub === 'push') expect(c.env).toEqual([`KIT_ACCEPT_TOKEN=${TOKEN}`])
      else expect(c.env).toEqual([])
    }
    expect(gits.filter((c) => c.env.join().includes(TOKEN))).toHaveLength(1)
  })

  test('the push argv has the exact refspec and no force; the fetch checks objects', async () => {
    const r = await apply()
    expect(r.code).toBe(0)
    const gits = calls().filter((c) => c.who === 'git')
    const push = gits.find((c) => c.argv.includes(' push '))!
    const words = push.argv.split(' ')
    expect(words).toContain('HEAD:refs/heads/feature')
    expect(words.slice(words.indexOf('push'))).toEqual(expect.arrayContaining(['push', '--no-verify']))
    for (const w of words) {
      expect(w).not.toMatch(/^\+/)
      expect(w).not.toMatch(/^--force|^-f$|^--mirror|^--delete|^--prune/)
    }
    expect(gits.find((c) => c.argv.includes(' commit '))!.argv).toContain('--no-verify')
    expect(push.argv).toContain(' --no-verify ')
    const fetch = gits.find((c) => c.argv.includes(' fetch '))!
    expect(fetch.argv).toContain('transfer.fsckObjects=true')
    expect(fetch.argv).toContain('fetch.fsckObjects=true')
    const ls = gits.find((c) => c.argv.includes(' ls-remote '))!
    expect(ls.argv).toContain('--exit-code')
    expect(ls.argv).toContain('refs/heads/feature')
  })

  test('without replace a removed file stays; a dry run with replace lists its deletion', async () => {
    const kept = await apply()
    expect(kept.code).toBe(0)
    expect(sh(bare, 'git', 'show', 'feature:gen/old.txt')).toBe('old')
  })

  test('a dry run with replace lists the deletion and pushes nothing', async () => {
    await seedFromComment('--replace')
    const r = await apply(['--replace', '--dry-run', '--json'])
    expect(r.code).toBe(0)
    const files = (JSON.parse(r.stdout) as { files: StagedFile[] }).files
    expect(files).toContainEqual({ status: 'D', path: 'gen/old.txt' })
    expect(remoteHead()).toBe(sha)
    expect(patches()).toBe('')
  })

  test('with --replace the commit removes the file', async () => {
    await seedFromComment('--replace')
    const r = await apply(['--replace'])
    expect(r.code).toBe(0)
    expect(sh(bare, 'git', 'ls-tree', '-r', '--name-only', 'feature', 'gen')).toBe(
      'gen/keep.txt\ngen/new.txt\ngen/sub/changed.txt',
    )
  })

  test('the branch moved: it fails, pushes nothing and restores the box with the failure link and reason', async () => {
    put(work, 'src/other.txt', 'x\n')
    git(work, 'add', '-A')
    git(work, 'commit', '-q', '-m', 'moved')
    git(work, 'push', '-q', bare, 'feature')
    const moved = remoteHead()
    const r = await apply()
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('moved while accepting')
    expect(remoteHead()).toBe(moved)
    expect(patches()).toContain('Accepting **Generated code**')
    const last = lastPatch()
    expect(last).toContain(boxLine(TITLE))
    expect(last).toContain('Last accept failed: [run](file://')
    expect(last).toContain('/actions/runs/777')
    expect(last).toContain('moved while accepting')
    expect(revoked).toHaveLength(0)
    noSecrets(r)
  })

  test('the branch moves between ls-remote and push: the push is rejected, nothing is overwritten, the box is restored, the token is revoked', async () => {
    put(work, 'src/other.txt', 'x\n')
    git(work, 'add', '-A')
    git(work, 'commit', '-q', '-m', 'moved later')
    const later = git(work, 'rev-parse', 'HEAD')
    writeFileSync(
      join(state, 'after-lsremote.sh'),
      `GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 ${REAL_GIT} -C ${work} push -q ${bare} feature\n`,
    )
    const r = await apply()
    expect(r.code).toBe(1)
    expect(remoteHead()).toBe(later)
    expect(sh(bare, 'git', 'rev-list', '--count', `${sha}..feature`)).toBe('1')
    expect(lastPatch()).toContain('Last accept failed')
    expect(revoked).toEqual([`Bearer ${TOKEN}`])
    noSecrets(r)
  })

  test('a decoy ref ending in refs/heads/<branch> at the old sha does not pass for the real branch', async () => {
    put(work, 'src/other.txt', 'x\n')
    git(work, 'add', '-A')
    git(work, 'commit', '-q', '-m', 'moved')
    git(work, 'push', '-q', bare, 'feature')
    const moved = remoteHead()
    sh(bare, 'git', 'update-ref', 'refs/heads/a/refs/heads/feature', sha)
    expect(sh(bare, 'git', 'ls-remote', bare, 'refs/heads/feature').split('\n')).toHaveLength(2)
    const r = await apply()
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('moved while accepting')
    expect(remoteHead()).toBe(moved)
    expect(revoked).toHaveLength(0)
  })

  test('a read-only actor is refused before anything is touched', async () => {
    setState('permission.json', { permission: 'read' })
    const r = await apply()
    refused(r, 4, 'does not have write access')
    expect(remoteHead()).toBe(sha)
    expect(patches()).toBe('')
  })

  test('a fork PR is refused and the box is given back with the reason', async () => {
    setState('pr.json', prJson({ head: { sha, ref: 'feature', repo: { full_name: 'fork/r' } } }))
    const r = await apply()
    refused(r, 4, 'fork')
    expect(remoteHead()).toBe(sha)
    expect(lastPatch()).toContain('Last accept failed')
    expect(lastPatch()).toContain('comes from a fork')
    expect(lastPatch()).toContain(boxLine(TITLE))
  })

  test('a PR whose base is another repository is refused', async () => {
    setState('pr.json', prJson({ base: { repo: { full_name: 'fork/r' } } }))
    refused(await apply(), 4, 'comes from a fork')
    expect(remoteHead()).toBe(sha)
  })

  test('a closed PR is refused', async () => {
    setState('pr.json', prJson({ state: 'closed' }))
    refused(await apply(), 4, 'is not open')
    expect(remoteHead()).toBe(sha)
  })

  test.each(['-flag', 'a..b', 'a//b', 'a/.b', 'a b', 'a/', 'a.lock', 'a.'])(
    'the branch name %j is not accepted',
    async (ref) => {
      setState('pr.json', prJson({ head: { sha, ref, repo: { full_name: REPO } } }))
      refused(await apply(), 4, 'is not accepted')
      expect(remoteHead()).toBe(sha)
    },
  )

  test('a comment on another PR, from another name, or not by the bot is refused and left alone', async () => {
    seedComment(tickedBody(), { issue_url: `https://api.github.com/repos/${REPO}/issues/6` })
    refused(await apply(), 4, 'is not on #5')
    seedComment(tickedBody().replace(nameMarker('codegen'), nameMarker('other')))
    refused(await apply(), 4, 'is not the codegen comment')
    seedComment(tickedBody(), { user: { login: 'mallory' } })
    refused(await apply(), 4, 'not written by github-actions[bot]')
    seedComment(tickedBody().replace(boxLine(TITLE, true), boxLine(TITLE)))
    refused(await apply(), 4, 'not ticked')
    expect(patches()).toBe('')
    expect(remoteHead()).toBe(sha)
  })

  test('an actor that is not a login is a usage error', async () => {
    const r = await fx.kit(
      ['accept', 'apply', ...shared, '--pr', '5', '--comment', '11', '--actor', 'bad actor;x'],
      { env: env() },
    )
    refused(r, 2, 'not a GitHub login')
  })

  test('a comment for an older head, or a run of another sha, is refused', async () => {
    seedComment(tickedBody({ sha: 'b'.repeat(40) }))
    refused(await apply(), 4, 'the branch is at')
    seedComment()
    setState('run.json', runJson({ head_sha: 'c'.repeat(40) }))
    refused(await apply(), 4, `run ${RUN} ran`)
    setState('run.json', runJson({ head_repository: { full_name: 'fork/r' } }))
    refused(await apply(), 4, 'is not from')
    expect(remoteHead()).toBe(sha)
  })

  test('a comment with a run marker that is missing is refused', async () => {
    seedComment(tickedBody().replace(/<!-- kit-accept-run .* -->\n/, ''))
    refused(await apply(), 4, 'names no run')
  })

  test('the artifact replaced after the comment is refused: another id, or the same id with other content', async () => {
    setState('artifacts.json', { artifacts: [{ id: ART_ID + 1, name: 'codegen', expired: false }] })
    refused(await apply(), 4, 'not the one the comment showed')
    expect(lastPatch()).toContain('Last accept failed')
    expect(remoteHead()).toBe(sha)

    setState('artifacts.json', { artifacts: [{ id: ART_ID, name: 'codegen', expired: false }] })
    put(state, 'artifact/new.txt', 'replaced after the comment\n')
    const r = await apply()
    refused(r, 1, 'differs from the one the comment showed')
    expect(remoteHead()).toBe(sha)
    expect(lastPatch()).toContain('Last accept failed')
  })

  test('an expired or missing artifact is refused', async () => {
    setState('artifacts.json', { artifacts: [{ id: ART_ID, name: 'codegen', expired: true }] })
    refused(await apply(), 4, 'not the one the comment showed')
    setState('artifacts.json', { artifacts: [] })
    refused(await apply(), 4, 'not the one the comment showed')
  })

  test('files that differ from the list the comment showed are refused', async () => {
    seedComment(tickedBody({ files: [{ status: 'A', path: 'gen/zzz.txt' }] }))
    refused(await apply(), 1, 'differ from the list the comment showed')
    expect(remoteHead()).toBe(sha)
  })

  test('a transient API error before the box goes in progress still unticks the box, with a short reason', async () => {
    writeFileSync(join(state, 'artifacts.fail'), '')
    const r = await apply()
    expect(r.code).not.toBe(0)
    expect(remoteHead()).toBe(sha)
    const last = lastPatch()
    expect(last).toContain(boxLine(TITLE))
    expect(last).toContain('Last accept failed')
    expect(last).not.toContain('HTTP 502')
    expect(last).not.toContain('Accepting **')
  })

  test('the comment is re-read before the in-progress write and left alone when its run marker changed', async () => {
    seedComment()
    const other = tickedBody({ artifact: '99' })
    setState('swap.json', {
      body: other,
      user: { login: 'github-actions[bot]' },
      issue_url: `https://api.github.com/repos/${REPO}/issues/5`,
    })
    setState('swap.after', '1')
    const r = await apply()
    refused(r, 4, 'changed while it was being checked')
    expect(patches()).toBe('')
    expect(remoteHead()).toBe(sha)
  })

  test('a comment unticked by someone between the reads is not applied', async () => {
    setState('swap.json', {
      body: tickedBody().replace(boxLine(TITLE, true), boxLine(TITLE)),
      user: { login: 'github-actions[bot]' },
      issue_url: `https://api.github.com/repos/${REPO}/issues/5`,
    })
    setState('swap.after', '1')
    refused(await apply(), 4, 'changed while it was being checked')
    expect(remoteHead()).toBe(sha)
  })

  test('an unexpected (non-kit) error gives the box back with a generic reason, not its text', async () => {
    setState('artifacts.json', 'not json <b>')
    const r = await apply()
    expect(r.code).not.toBe(0)
    expect(lastPatch()).toContain('Last accept failed')
    expect(lastPatch()).toContain('unexpected error')
    expect(lastPatch()).not.toContain('<b>')
    expect(lastPatch()).not.toContain('not json')
  })

  test('a failure restores the box only when the comment still carries the marker being applied', async () => {
    put(work, 'src/other.txt', 'x\n')
    git(work, 'add', '-A')
    git(work, 'commit', '-q', '-m', 'moved')
    git(work, 'push', '-q', bare, 'feature')
    setState('swap.json', {
      body: tickedBody({ artifact: '99' }),
      user: { login: 'github-actions[bot]' },
      issue_url: `https://api.github.com/repos/${REPO}/issues/5`,
    })
    setState('swap.after', '2')
    const r = await apply()
    refused(r, 1, 'moved while accepting')
    expect(patches().split('=====\n').filter(Boolean)).toHaveLength(1)
    expect(patches()).toContain('Accepting **')
    expect(patches()).not.toContain('Last accept failed')
  })

  test('a head on the default branch is refused, nothing pushed, box restored', async () => {
    setState('repo.json', { default_branch: 'feature' })
    const r = await apply()
    refused(r, 1, 'feature is the default branch')
    expect(remoteHead()).toBe(sha)
    expect(lastPatch()).toContain('Last accept failed')
  })

  test('a protected branch is refused, and so is one whose lookup fails', async () => {
    setState('branch.json', { protected: true })
    const r = await apply()
    refused(r, 1, 'feature is protected')
    expect(remoteHead()).toBe(sha)
    expect(lastPatch()).toContain('Last accept failed')
    writeFileSync(join(state, 'branch.fail'), '')
    refused(await apply(), 1, 'could not read branch feature')
    expect(remoteHead()).toBe(sha)
  })

  test('a run of another event, branch or workflow file is refused by apply', async () => {
    setState('run.json', runJson({ event: 'push' }))
    refused(await apply(), 4, 'event is push')
    expect(remoteHead()).toBe(sha)
    setState('run.json', runJson({ head_branch: 'other' }))
    refused(await apply(), 4, 'not feature')
    setState('run.json', runJson({ path: '.github/workflows/other.yml@refs/heads/main' }))
    refused(await apply(['--workflow', 'ci.yml']), 4, 'not ci.yml')
    expect(remoteHead()).toBe(sha)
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
    seedComment(tickedBody({ files: [] }))
    refused(await apply(), 1, 'nothing to accept')
  })

  test('a tracked symlink inside dir cannot carry the copy outside the checkout', async () => {
    const outside = join(root, 'outside')
    mkdirSync(outside)
    advance(() => symlinkSync(outside, join(work, 'gen/sub')))
    const r = await apply()
    refused(r, 1, 'symlink')
    expect(readdirSync(outside)).toEqual([])
    expect(remoteHead()).toBe(sha)
    expect(lastPatch()).toContain('Last accept failed')
  })

  test('with replace the tracked symlink is removed first, and nothing is written outside', async () => {
    const outside = join(root, 'outside')
    mkdirSync(outside)
    advance(() => symlinkSync(outside, join(work, 'gen/sub')))
    await seedFromComment('--replace')
    const r = await apply(['--replace'])
    expect({ code: r.code, err: r.code === 0 ? '' : r.stderr }).toEqual({ code: 0, err: '' })
    expect(readdirSync(outside)).toEqual([])
    expect(sh(bare, 'git', 'ls-tree', 'feature', 'gen/sub/changed.txt')).toStartWith('100644 blob')
  })

  test('a symlinked final file under dir is refused too', async () => {
    const outside = join(root, 'outside')
    mkdirSync(outside)
    advance(() => symlinkSync(join(outside, 'target.txt'), join(work, 'gen/new.txt')))
    const r = await apply()
    refused(r, 1, 'symlink')
    expect(readdirSync(outside)).toEqual([])
  })

  test('a dir with glob characters is a literal path: it cannot match, add or remove other directories', async () => {
    const dirFlags = ['--name', 'codegen', '--dir', 'g*', '--title', TITLE, '--replace']
    await fx.kit(['accept', 'comment', ...dirFlags, '--run', RUN, '--sha', sha], { env: env() })
    seedComment(readFileSync(join(state, 'posted.txt'), 'utf8').replace(boxLine(TITLE), boxLine(TITLE, true)))
    const r = await fx.kit(
      ['accept', 'apply', ...dirFlags, '--pr', '5', '--comment', '11', '--actor', 'octocat'],
      { env: env() },
    )
    expect({ code: r.code, err: r.code === 0 ? '' : r.stderr }).toEqual({ code: 0, err: '' })
    expect(sh(bare, 'git', 'show', 'feature:gen/old.txt')).toBe('old')
    expect(sh(bare, 'git', 'show', 'feature:g*/new.txt')).toBe('new')
  })

  test('a gitlink under dir whose removal stages .gitmodules outside dir is refused, nothing committed', async () => {
    advance(() => {
      put(
        work,
        '.gitmodules',
        '[submodule "gen/mod"]\n\tpath = gen/mod\n\turl = https://example.invalid/x.git\n',
      )
      git(work, 'add', '.gitmodules')
      git(work, 'update-index', '--add', '--cacheinfo', `160000,${sha},gen/mod`)
    }, false)
    const r = await apply(['--replace'])
    refused(r, 1, 'outside gen')
    expect(remoteHead()).toBe(sha)
    expect(lastPatch()).toContain('Last accept failed')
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

  test('the final redaction removes the App key from an error that carries it, and from the comment', async () => {
    writeFileSync(join(state, 'leak.commit'), `fatal: something ${KEY_B64} happened\n`)
    const r = await apply()
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('***')
    noSecrets(r)
    expect(patches()).not.toContain(KEY_B64)
  })

  test('a push that fails and echoes the token is redacted, and the token is revoked', async () => {
    writeFileSync(join(state, 'leak.push'), `remote: denied for ${TOKEN}\n`)
    const r = await apply()
    expect(r.code).toBe(1)
    noSecrets(r)
    expect(patches()).not.toContain(TOKEN)
    expect(revoked).toEqual([`Bearer ${TOKEN}`])
    expect(remoteHead()).toBe(sha)
  })

  test('the token is revoked after a successful push', async () => {
    expect((await apply()).code).toBe(0)
    expect(revoked).toEqual([`Bearer ${TOKEN}`])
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

  test('the credential helper reads only the env var', async () => {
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
