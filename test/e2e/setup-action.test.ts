import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/**
 * The setup action's version resolution (.github/actions/setup/resolve-versions.sh), run as the
 * action runs it: inputs in the environment, the repo as the working directory, answers in
 * $GITHUB_OUTPUT. Needs bash and jq, as the runners have.
 */

const ACTION = resolve(import.meta.dir, '../../.github/actions/setup')
const MISE = '[tools]\nbun = "1.4.5"\nktlint = "1.8.0"\n'

let repo: string
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'kit-setup-action-'))
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

const file = (path: string, text: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true })
  writeFileSync(join(repo, path), text)
}

function resolveVersions(inputs: { bun?: string; mise?: string; java?: string; ruby?: string } = {}) {
  const out = join(repo, '.github-output')
  writeFileSync(out, '')
  const proc = Bun.spawnSync(['bash', join(ACTION, 'resolve-versions.sh')], {
    cwd: repo,
    env: {
      PATH: process.env.PATH ?? '',
      GITHUB_OUTPUT: out,
      BUN_INPUT: inputs.bun ?? '',
      MISE_INPUT: inputs.mise ?? 'false',
      JAVA_INPUT: inputs.java ?? 'false',
      RUBY_INPUT: inputs.ruby ?? 'false',
    },
  })
  const outputs = Object.fromEntries(
    readFileSync(out, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split('=') as [string, string]),
  )
  return { code: proc.exitCode, outputs, log: proc.stdout.toString() + proc.stderr.toString() }
}

describe.skipIf(!Bun.which('jq') || !Bun.which('bash'))('setup action: bun version', () => {
  test('mise: true with a bun pin in mise.toml: mise installs bun, setup-bun stays out', () => {
    // The consumer's layout: no root package.json, kit in .kit/, bun pinned in mise.toml only.
    file('mise.toml', MISE)
    file('.kit/package.json', '{ "devDependencies": { "@jordond/kit": "0.19.0" } }')
    const r = resolveVersions({ mise: 'true' })
    expect(r.code).toBe(0)
    expect(r.outputs).toMatchObject({ bun: '1.4.5', 'bun-source': 'mise' })
  })

  test('the mise pin beats packageManager, which is the next fallback', () => {
    file('mise.toml', MISE)
    file('package.json', '{ "packageManager": "bun@1.3.9" }')
    expect(resolveVersions({ mise: 'true' }).outputs).toMatchObject({ bun: '1.4.5', 'bun-source': 'mise' })
    expect(resolveVersions({ mise: 'false' }).outputs).toMatchObject({
      bun: '1.3.9',
      'bun-source': 'manifest',
    })
  })

  test('bun-version wins over everything', () => {
    file('mise.toml', MISE)
    file('package.json', '{ "packageManager": "bun@1.3.9" }')
    expect(resolveVersions({ mise: 'true', bun: '1.2.0' }).outputs).toMatchObject({
      bun: '1.2.0',
      'bun-source': 'input',
    })
  })

  test('every way mise.toml spells a tool', () => {
    for (const [text, version] of [
      ['[tools]\nnode = "24"\n"bun" = \'1.4.5\' # pinned\n', '1.4.5'],
      ['[tools]\nbun = { version = "1.4.2" }\n', '1.4.2'],
      ['[tools]\nbun = ["1.4.1", "1.3.14"]\n', '1.4.1'],
      ['[tools.bun]\nversion = "1.4.0"\n', '1.4.0'],
      ['[tools]\nbun = "latest"\n', 'latest'],
    ] as const) {
      file('mise.toml', text)
      expect(resolveVersions({ mise: 'true' }).outputs).toMatchObject({ bun: version, 'bun-source': 'mise' })
    }
    rmSync(join(repo, 'mise.toml'))
    file('.mise.toml', MISE)
    expect(resolveVersions({ mise: 'true' }).outputs['bun-source']).toBe('mise')
  })

  test('a mise.toml that does not pin bun falls back to the manifest', () => {
    // `bun` under another table, or as part of another key, is not a pin.
    file('mise.toml', '[tools]\nktlint = "1.8.0"\nbunyan = "1"\n\n[env]\nbun = "9.9.9"\n')
    file(
      '.kit/package.json',
      '{ "devEngines": { "packageManager": { "name": "bun", "version": "1.3.11" } } }',
    )
    expect(resolveVersions({ mise: 'true' }).outputs).toMatchObject({
      bun: '1.3.11',
      'bun-source': 'manifest',
    })
  })

  test('packageManager: the hash is dropped; another manager is not a bun pin', () => {
    file('package.json', '{ "packageManager": "bun@1.3.12+sha512.abc" }')
    expect(resolveVersions().outputs.bun).toBe('1.3.12')
    file('package.json', '{ "packageManager": "pnpm@10.0.0" }')
    expect(resolveVersions().outputs).toMatchObject({ bun: '1.3.14', 'bun-source': 'default' })
  })

  test('no pin anywhere: the default, with a warning that names it', () => {
    const r = resolveVersions()
    expect(r.outputs).toMatchObject({ bun: '1.3.14', 'bun-source': 'default' })
    expect(r.log).toContain('::warning::')
    expect(r.log).toContain('1.3.14')
    // A pinned repo gets no warning.
    file('package.json', '{ "packageManager": "bun@1.3.9" }')
    expect(resolveVersions().log).not.toContain('::warning::')
  })

  test('java and ruby resolve as before', () => {
    expect(resolveVersions({ java: 'true', ruby: 'true' }).outputs).toMatchObject({ java: '21', ruby: '3.4' })
    expect(resolveVersions({ java: '17', ruby: '3.3' }).outputs).toMatchObject({ java: '17', ruby: '3.3' })
    const none = resolveVersions().outputs
    expect(none.java ?? none.ruby).toBeUndefined()
  })
})

describe('setup action: steps', () => {
  const action = readFileSync(join(ACTION, 'action.yml'), 'utf8')

  test('setup-bun is skipped when mise provides bun, and mise runs first', () => {
    const mise = action.indexOf('uses: jdx/mise-action@')
    const setupBun = action.indexOf('uses: oven-sh/setup-bun@')
    expect(mise).toBeGreaterThan(0)
    expect(setupBun).toBeGreaterThan(mise)
    const step = action.slice(action.lastIndexOf('\n    - ', setupBun), setupBun)
    expect(step).toContain("if: steps.versions.outputs.bun-source != 'mise'")
  })

  test('the resolver gets every input it reads', () => {
    for (const name of ['BUN_INPUT', 'MISE_INPUT', 'JAVA_INPUT', 'RUBY_INPUT'])
      expect(action).toContain(`${name}:`)
    expect(action).toContain('resolve-versions.sh')
  })
})
