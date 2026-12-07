import { afterEach, describe, expect, test } from 'bun:test'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExitCode, KitError } from '../../src/lib/errors'
import {
  assertNoSymlinks,
  DEFAULT_PATTERN,
  digestArtifact,
  listArtifact,
  MAX_FILE_BYTES,
  pathProblem,
  validateDir,
  validateDirName,
} from '../../src/lib/accept/apply'
import {
  maskLine,
  mintInstallationToken,
  redact,
  revokeInstallationToken,
  signJwt,
} from '../../src/lib/accept/app-token'
import {
  BOX_TAG,
  boxLine,
  currentBody,
  fileRows,
  isTicked,
  markInProgress,
  MAX_ROWS,
  mergedOnlyBody,
  nameMarker,
  parseNameStatus,
  parseRunMarker,
  restoreBox,
  runMarker,
  sameMarker,
  sanitizeReason,
  sanitizePath,
  staleBody,
} from '../../src/lib/accept/comment'
import { acceptOptions } from '../../src/lib/accept/gh'

const SHA = 'a'.repeat(40)
const DIGEST = 'd'.repeat(64)
const input = {
  name: 'codegen',
  title: 'Generated code',
  sha: SHA,
  run: '42',
  artifact: '7',
  digest: DIGEST,
  runUrl: 'https://x/runs/42',
}
const dirs: string[] = []
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'kit-accept-unit-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('comment bodies', () => {
  test('stale: markers, rows and the unticked box', () => {
    const body = staleBody({
      ...input,
      files: [
        { status: 'A', path: 'a.txt' },
        { status: 'M', path: 'b/c.txt' },
        { status: 'D', path: 'd.txt' },
      ],
    })
    expect(body).toContain(nameMarker('codegen'))
    expect(parseRunMarker(body)).toEqual({ sha: SHA, run: '42', artifact: '7', digest: DIGEST })
    expect(body).toContain('```\nA a.txt\nM b/c.txt\nD d.txt\n```')
    expect(body).toContain(
      '- [ ] **Accept Generated code** (commits it to this branch) <!-- kit-accept-box -->',
    )
    expect(isTicked(body, 'Generated code')).toBe(false)
  })

  test('current and merged-only bodies carry the name marker and no box', () => {
    expect(currentBody(input)).toContain(nameMarker('codegen'))
    expect(currentBody(input)).not.toContain(BOX_TAG)
    const merged = mergedOnlyBody(input)
    expect(merged).toContain('differs only when merged with the base')
    expect(merged).not.toContain(BOX_TAG)
  })

  test('rows are capped at 60 and the rest counted', () => {
    const files = Array.from({ length: 75 }, (_, i) => ({ status: 'A' as const, path: `f${i}.txt` }))
    const rows = fileRows(files).split('\n')
    expect(rows).toHaveLength(MAX_ROWS + 3)
    expect(rows.at(-2)).toBe('... and 15 more')
  })

  test('paths are sanitised: nothing outside [A-Za-z0-9 ._/+-] survives', () => {
    expect(sanitizePath('a/b c.d+e-f_g')).toBe('a/b c.d+e-f_g')
    expect(sanitizePath('x```\n<!-- kit-accept-box -->|`$')).toBe('x??????-- kit-accept-box --????')
    expect(fileRows([{ status: 'A', path: '```\n- [x] **Accept' }])).not.toContain('- [x]')
  })

  test('the name marker and run marker parse back; a bad run marker does not', () => {
    const m = { sha: SHA, run: '7', artifact: '9', digest: DIGEST }
    expect(parseRunMarker(`text\n${runMarker(m)}\n`)).toEqual(m)
    expect(parseRunMarker('<!-- kit-accept-run abc 7 -->')).toBeUndefined()
    expect(parseRunMarker(`<!-- kit-accept-run ${SHA} 7 -->`)).toBeUndefined()
    expect(sameMarker(m, { ...m })).toBe(true)
    expect(sameMarker(m, { ...m, artifact: '10' })).toBe(false)
    expect(sameMarker(m, { ...m, digest: 'e'.repeat(64) })).toBe(false)
    expect(parseRunMarker('')).toBeUndefined()
  })
})

describe('box transitions', () => {
  const stale = staleBody({ ...input, files: [{ status: 'M', path: 'a' }] })
  const ticked = stale.replace(boxLine('Generated code'), boxLine('Generated code', true))

  test('ticked is recognised, unticked is not', () => {
    expect(isTicked(ticked, 'Generated code')).toBe(true)
    expect(isTicked(stale, 'Generated code')).toBe(false)
  })

  test('ticked -> in progress with the run link; the ticked line is gone', () => {
    const body = markInProgress(ticked, 'Generated code', 'https://x/runs/99')
    expect(body).toContain('[run](https://x/runs/99)')
    expect(body).not.toContain('- [x] **Accept')
    expect(body).toContain(BOX_TAG)
  })

  test('in progress -> unticked plus the failure link, once', () => {
    const inProgress = markInProgress(ticked, 'Generated code', 'https://x/runs/99')
    const failed = restoreBox(inProgress, 'Generated code', 'https://x/runs/99')
    expect(failed).toContain(boxLine('Generated code'))
    expect(failed).toContain('Last accept failed: [run](https://x/runs/99)')
    const again = restoreBox(
      markInProgress(failed, 'Generated code', 'https://x/runs/100'),
      'Generated code',
      'https://x/runs/100',
    )
    expect(again.match(/Last accept failed/g)).toHaveLength(1)
    expect(again).toContain('runs/100')
  })

  test('the failure line carries a short sanitised reason', () => {
    const failed = restoreBox(
      ticked,
      'Generated code',
      'https://x/runs/9',
      'branch moved\n<script>`x`</script> ' + 'y'.repeat(300),
    )
    const line = failed.split('\n').find((l) => l.includes('Last accept failed'))!
    expect(line).toContain(': branch moved')
    expect(line).not.toContain('\n')
    expect(line.length).toBeLessThan(260)
    expect(sanitizeReason('a<b>`c`\nsecond')).toBe('a?b??c?')
  })

  test('each transition drops an earlier failure line on its own', () => {
    const failed = restoreBox(ticked, 'Generated code', 'https://x/runs/1')
    expect(markInProgress(failed, 'Generated code', 'u')).not.toContain('Last accept failed')
    expect(
      restoreBox(failed, 'Generated code', 'https://x/runs/2').match(/Last accept failed/g),
    ).toHaveLength(1)
  })

  test('a body without the box is returned unchanged', () => {
    expect(markInProgress('nothing', 't', 'u')).toBe('nothing')
    expect(restoreBox('nothing', 't', 'u')).toBe('nothing')
  })
})

test('parseNameStatus reads git -z output', () => {
  expect(parseNameStatus('A\0a b.txt\0M\0c.txt\0D\0d/e.txt\0')).toEqual([
    { status: 'A', path: 'a b.txt' },
    { status: 'M', path: 'c.txt' },
    { status: 'D', path: 'd/e.txt' },
  ])
  expect(parseNameStatus('')).toEqual([])
})

describe('options', () => {
  test('defaults artifact and title to the name; rejects a name that could close a marker', () => {
    const o = acceptOptions({ name: 'codegen', dir: 'gen' })
    expect(o).toMatchObject({
      artifact: 'codegen',
      title: 'codegen',
      pattern: DEFAULT_PATTERN,
      replace: false,
    })
    expect(() => acceptOptions({ name: 'a --> b', dir: 'gen' })).toThrow(KitError)
    expect(() => acceptOptions({ name: 'a', dir: 'gen', title: 'two\nlines' })).toThrow(KitError)
  })
})

describe('artifact paths', () => {
  const re = new RegExp(DEFAULT_PATTERN)
  test.each([
    ['a.txt', undefined],
    ['sub/dir/file-1_2.json', undefined],
  ])('%s is accepted', (path, problem) => expect(pathProblem(path, re)).toBe(problem))

  test.each([
    '../x',
    'a/../b',
    '/abs',
    'a//b',
    './a',
    '.git/config',
    'a/.git/config',
    'a/.GIT/x',
    'a/.gitattributes',
    '.gitmodules',
    'git~1/x',
    'a\\b',
    '-flag',
    'sp ace',
    'a\nb',
    '',
  ])('%j is refused', (path) => expect(pathProblem(path, re)).toBeString())

  test('a custom pattern is applied to the whole relative path', () => {
    expect(pathProblem('a.json', /^[a-z]+\.json$/)).toBeUndefined()
    expect(pathProblem('a.txt', /^[a-z]+\.json$/)).toContain('pattern')
  })
})

describe('listArtifact', () => {
  const re = new RegExp(DEFAULT_PATTERN)

  test('lists regular files in subdirectories', () => {
    const root = tmp()
    mkdirSync(join(root, 'sub'))
    writeFileSync(join(root, 'a.txt'), 'a')
    writeFileSync(join(root, 'sub/b.txt'), 'b')
    expect(listArtifact(root, re).map((f) => f.path)).toEqual(['a.txt', 'sub/b.txt'])
  })

  test('a symlink (to a file, or a directory) is refused', () => {
    const root = tmp()
    writeFileSync(join(root, 'a.txt'), 'a')
    symlinkSync('/etc/hostname', join(root, 'link'))
    expect(() => listArtifact(root, re)).toThrow('not a regular file')
    const root2 = tmp()
    writeFileSync(join(root2, 'a.txt'), 'a')
    symlinkSync(tmpdir(), join(root2, 'dirlink'))
    expect(() => listArtifact(root2, re)).toThrow('not a regular file')
  })

  test('a bad path, an oversize file, too many files and an empty artifact are refused', () => {
    const bad = tmp()
    writeFileSync(join(bad, '.gitattributes'), 'x')
    expect(() => listArtifact(bad, re)).toThrow('.git')
    const big = tmp()
    writeFileSync(join(big, 'big.bin'), Buffer.alloc(MAX_FILE_BYTES + 1))
    expect(() => listArtifact(big, re)).toThrow('MiB')
    const many = tmp()
    for (let i = 0; i < 2001; i++) writeFileSync(join(many, `f${i}`), '')
    expect(() => listArtifact(many, re)).toThrow('2000')
    expect(() => listArtifact(tmp(), re)).toThrow('no files')
  })

  test('the total is capped at 50 MiB', () => {
    const root = tmp()
    for (let i = 0; i < 11; i++) writeFileSync(join(root, `f${i}`), Buffer.alloc(MAX_FILE_BYTES))
    expect(() => listArtifact(root, re)).toThrow('in total')
  })
})

describe('dir', () => {
  test.each([
    '/abs',
    '..',
    'a/../b',
    '../out',
    '.github',
    '.github/workflows',
    '.GitHub/x',
    '.git',
    'a/.git',
    '',
    '.',
    'C:/x',
    'a\\b',
    'a//b',
  ])('%j is refused', (dir) => expect(() => validateDirName(dir)).toThrow(KitError))

  test('a plain dir is accepted and a trailing slash is dropped', () => {
    expect(validateDirName('src/generated/')).toBe('src/generated')
    expect(validateDirName('licences')).toBe('licences')
  })

  test('a symlinked dir, or a symlink in any component, is refused', () => {
    const root = tmp()
    const outside = tmp()
    symlinkSync(outside, join(root, 'gen'))
    expect(() => validateDir(root, 'gen')).toThrow('symlink')
    mkdirSync(join(root, 'real'))
    symlinkSync(outside, join(root, 'real/inner'))
    expect(() => validateDir(root, 'real/inner/deep')).toThrow('symlink')
    expect(() => assertNoSymlinks(root, 'real/inner/x.txt')).toThrow('symlink')
  })

  test('a dir that does not exist yet is fine', () => {
    const root = tmp()
    expect(validateDir(root, 'new/dir')).toBe('new/dir')
  })

  test('a refusal is exit 1, not a crash', () => {
    try {
      validateDirName('..')
      throw new Error('should throw')
    } catch (e) {
      expect((e as KitError).exitCode).toBe(ExitCode.failed)
    }
  })
})

test('digestArtifact depends on paths and contents, not on order or timestamps', () => {
  const a = tmp()
  writeFileSync(join(a, 'x.txt'), '1')
  writeFileSync(join(a, 'y.txt'), '2')
  const re = new RegExp(DEFAULT_PATTERN)
  const base = digestArtifact(listArtifact(a, re))
  expect(base).toMatch(/^[0-9a-f]{64}$/)
  expect(digestArtifact(listArtifact(a, re).reverse())).toBe(base)
  writeFileSync(join(a, 'y.txt'), '3')
  expect(digestArtifact(listArtifact(a, re))).not.toBe(base)
  const b = tmp()
  writeFileSync(join(b, 'x.txt'), '1')
  writeFileSync(join(b, 'z.txt'), '2')
  expect(digestArtifact(listArtifact(b, re))).not.toBe(base)
})

describe('app token', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const b64 = Buffer.from(pem).toString('base64')
  const decode = (part: string): Record<string, unknown> =>
    JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>

  test('the JWT is RS256 with iat now-60, exp now+300 and the App id, and verifies', () => {
    const jwt = signJwt('12345', pem, 1_000_000)
    const [h, p, s] = jwt.split('.') as [string, string, string]
    expect(decode(h)).toEqual({ alg: 'RS256', typ: 'JWT' })
    expect(decode(p)).toEqual({ iat: 999_940, exp: 1_000_300, iss: '12345' })
    const ok = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(s, 'base64url'))
    expect(ok).toBe(true)
    expect(jwt).not.toContain('=')
  })

  test('mints through the installation, limited to the repo and contents: write', async () => {
    const calls: { url: string; method: string; auth: string; body?: unknown }[] = []
    const stub = (async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>
      calls.push({
        url,
        method: init.method ?? 'GET',
        auth: headers.authorization!,
        ...(init.body ? { body: JSON.parse(init.body as string) } : {}),
      })
      if (url.endsWith('/installation')) return Response.json({ id: 777 })
      return Response.json({ token: 'ghs_secret' }, { status: 201 })
    }) as unknown as typeof fetch
    const token = await mintInstallationToken({
      appId: '12345',
      privateKeyBase64: b64,
      repo: 'owner/repo',
      fetch: stub,
      now: () => 5_000_000,
    })
    expect(token).toBe('ghs_secret')
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET https://api.github.com/repos/owner/repo/installation',
      'POST https://api.github.com/app/installations/777/access_tokens',
    ])
    expect(calls[1]!.body).toEqual({ repositories: ['repo'], permissions: { contents: 'write' } })
    const jwt = calls[0]!.auth.replace('Bearer ', '').split('.')
    expect(decode(jwt[1]!)).toMatchObject({ iss: '12345', exp: 5300 })
  })

  test('failures name the status and never the key or the token', async () => {
    const denied = (async () => new Response('nope ' + pem, { status: 401 })) as unknown as typeof fetch
    const err = await mintInstallationToken({
      appId: '1',
      privateKeyBase64: b64,
      repo: 'o/r',
      fetch: denied,
    }).catch((e: Error) => e)
    expect((err as Error).message).toContain('401')
    expect((err as Error).message).not.toContain('PRIVATE KEY')
    const garbage = await mintInstallationToken({
      appId: '1',
      privateKeyBase64: Buffer.from('not a key').toString('base64'),
      repo: 'o/r',
      fetch: denied,
    }).catch((e: Error) => e)
    expect((garbage as Error).message).toContain('not a usable RSA private key')
    expect((garbage as Error).message).not.toContain('not a key')
  })

  test('every request carries a 30 second timeout; revoke is DELETE /installation/token with the token, and never throws', async () => {
    const seen: { url: string; method?: string; signal?: AbortSignal | null; auth?: string }[] = []
    const stub = (async (url: string, init: RequestInit) => {
      seen.push({
        url,
        ...(init.method ? { method: init.method } : {}),
        signal: init.signal,
        auth: (init.headers as Record<string, string>).authorization!,
      })
      if (url.endsWith('/installation')) return Response.json({ id: 1 })
      return Response.json({ token: 'ghs_x' }, { status: 201 })
    }) as unknown as typeof fetch
    await mintInstallationToken({ appId: '1', privateKeyBase64: b64, repo: 'o/r', fetch: stub })
    expect(await revokeInstallationToken({ token: 'ghs_x', fetch: stub })).toBe(true)
    expect(seen.every((c) => c.signal instanceof AbortSignal)).toBe(true)
    expect(seen.at(-1)).toMatchObject({
      url: 'https://api.github.com/installation/token',
      method: 'DELETE',
      auth: 'Bearer ghs_x',
    })
    const boom = (async () => {
      throw new Error('down ghs_x')
    }) as unknown as typeof fetch
    expect(await revokeInstallationToken({ token: 'ghs_x', fetch: boom })).toBe(false)
  })

  test('the mask line and redaction', () => {
    expect(maskLine('tok')).toBe('::add-mask::tok')
    expect(redact('push tok failed with key', ['tok', 'key', undefined, ''])).toBe('push *** failed with ***')
  })
})
