import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { builtins } from '../../src/cli/builtins'
import { configSchema, RESERVED_SERVICE_NAMES } from '../../src/config/schema'
import {
  affectedTargets,
  isGradleTask,
  KTLINT_PATTERNS,
  ktlintPatterns,
  nativeTargets,
  planVerbs,
  selectTargets,
  targetCommands,
  touches,
} from '../../src/lib/targets'

const root = resolve(import.meta.dir, '../fixtures/bun-workers')
const config = configSchema.parse((await import(`${root}/kit.config.ts`)).default)

describe('isGradleTask', () => {
  test.each([
    ['spotlessCheck', true],
    [':shared:testAndroidHostTest', true],
    ['assembleDebug', true],
    ['./gradlew build', false],
    ['bun run test', false],
  ])('%s → %p', (s, want) => expect(isGradleTask(s)).toBe(want))
})

describe('selectTargets', () => {
  test('no names: everything plus workspace', () => {
    const s = selectTargets(config)
    expect(s.workspace).toBe(true)
    expect(s.targets.map(([n]) => n)).toEqual(['api', 'web', 'client'])
  })
  test('a JS target pulls in the workspace; a gradle one does not', () => {
    expect(selectTargets(config, ['api']).workspace).toBe(true)
    expect(selectTargets(config, ['client']).workspace).toBe(false)
    expect(selectTargets(config, ['workspace']).targets).toEqual([])
  })
  test('unknown name throws exit 2', () => {
    expect(() => selectTargets(config, ['nope'])).toThrow(/Unknown target/)
  })
})

describe('targetCommands', () => {
  test('false disables a verb', () => {
    const c = configSchema.parse({
      name: 'x',
      targets: { a: { kind: 'vite', dir: 'apps/api', test: false } },
    })
    expect(targetCommands(root, c, 'a', 'test')).toBeUndefined()
  })
  test('script defaults are skipped when the script is missing', () => {
    expect(targetCommands(root, config, 'web', 'test')).toBeUndefined()
  })
  test('worker deploy passes --env and sets KIT_ENV', () => {
    const c = configSchema.parse({
      name: 'x',
      targets: { a: { kind: 'worker', dir: 'apps/api', envs: ['s'] } },
    })
    const [cmd] = targetCommands(root, c, 'a', 'deploy', { env: 's' })!
    expect(cmd!.cmd).toEqual(['bun', 'x', 'wrangler', 'deploy', '--env', 's'])
    expect(cmd!.env).toEqual({ KIT_ENV: 's' })
  })
  test('deploy object form: run + before', () => {
    const c = configSchema.parse({
      name: 'x',
      targets: { a: { kind: 'custom', dir: '.', deploy: { run: 'ship it', before: ['env sync'] } } },
    })
    expect(targetCommands(root, c, 'a', 'deploy')![0]!.cmd).toEqual(['sh', '-c', 'ship it'])
  })
})

describe('planVerbs', () => {
  test('staged: only targets with staged files; workspace gets the files', () => {
    const groups = planVerbs(root, config, ['lint', 'build'], { staged: ['apps/web/src/a.astro'] })
    expect(groups.map((g) => g.title)).toEqual(['workspace', 'web'])
    expect(groups[0]!.commands.find((c) => c.title.startsWith('biome'))!.cmd).toEqual([
      'sh',
      '-c',
      'biome check . "$@"',
      'sh',
      'apps/web/src/a.astro',
    ])
  })
  test('a root-dir target is skipped when nothing is staged', () => {
    const c = configSchema.parse({ name: 'x', targets: { root: { kind: 'custom', dir: '.', lint: 'x' } } })
    expect(planVerbs(root, c, ['lint'], { staged: [] })).toEqual([])
    expect(planVerbs(root, c, ['lint'], { staged: ['a.ts'] }).map((g) => g.title)).toEqual(['root'])
  })
  test('staged with nothing staged plans nothing', () => {
    expect(planVerbs(root, config, ['lint'], { staged: [] })).toEqual([])
  })
})

describe('affected', () => {
  const shared = configSchema.parse({
    name: 'x',
    targets: {
      api: { kind: 'worker', dir: 'apps/api', paths: ['packages/shared', 'schema/**/*.sql'] },
      web: { kind: 'astro', dir: 'apps/web', paths: ['./packages/ui/'] },
      client: { kind: 'gradle', dir: 'apps/client' },
    },
  })
  const names = (files: string[], c = shared) => affectedTargets(root, c, files)

  test('a file under a target dir affects that target only', () => {
    expect(names(['apps/web/src/a.astro'])).toEqual(['web'])
    expect(names(['apps/api/src/a.ts', 'apps/client/shared/A.kt'])).toEqual(['api', 'client'])
    // A sibling dir sharing the prefix is not under the target.
    expect(names(['apps/api/a.ts', 'apps/api-old/a.ts'])).toEqual(['api', 'web', 'client'])
  })
  test('paths: a dir, a dir with ./ and a trailing slash, and a glob', () => {
    expect(names(['packages/shared/src/x.ts'])).toEqual(['api'])
    expect(names(['packages/ui/Button.tsx'])).toEqual(['web'])
    expect(names(['schema/v2/0001_init.sql'])).toEqual(['api'])
    expect(names(['schema/v2/readme.md'])).toEqual(['api', 'web', 'client'])
  })
  test('paths: a glob that matches directories owns everything under them', () => {
    const c = configSchema.parse({
      name: 'x',
      targets: {
        api: { kind: 'worker', dir: 'apps/api', paths: ['packages/*', 'libs/shared-*/'] },
        web: { kind: 'astro', dir: 'apps/web', paths: ['design/**'] },
      },
    })
    expect(names(['packages/core/src/deep/x.ts'], c)).toEqual(['api'])
    expect(names(['libs/shared-ui/src/x.ts'], c)).toEqual(['api'])
    expect(names(['design/tokens/a.json'], c)).toEqual(['web'])
    expect(names(['libs/private/x.ts'], c)).toEqual(['api', 'web'])
  })
  test('paths: !entry excludes after the positive entries; alone it adds nothing', () => {
    const c = configSchema.parse({
      name: 'x',
      targets: {
        api: {
          kind: 'worker',
          dir: 'apps/api',
          paths: ['packages/shared', '!packages/shared/docs', '!**/*.md'],
        },
        web: { kind: 'astro', dir: 'apps/web', paths: ['!packages/shared/docs'] },
        ui: { kind: 'vite', dir: 'apps/ui', paths: ['packages/shared/docs'] },
      },
    })
    expect(names(['packages/shared/src/x.ts'], c)).toEqual(['api'])
    expect(names(['packages/shared/docs/guide.txt'], c)).toEqual(['ui'])
    // Claimed by api and excluded: ignored, not unowned, so it fans out to nobody.
    expect(names(['packages/shared/README.md'], c)).toEqual([])
    expect(names(['packages/shared/README.md', 'apps/ui/a.ts'], c)).toEqual(['ui'])
    // Matched by an exclusion only (no positive entry, no dir): still unowned, every target.
    expect(names(['docs/README.md'], c)).toEqual(['api', 'web', 'ui'])
    expect(planVerbs(root, c, ['lint'], { affected: ['packages/shared/README.md'] })).toEqual([])
    // A target with only exclusions does not claim the rest of the repo.
    expect(touches(root, c.targets.web!, ['bun.lock', 'apps/api/a.ts'], c)).toBe(false)
    // Exclusions never apply to the target's own dir.
    expect(names(['apps/api/README.md'], c)).toEqual(['api'])
  })
  test('a change outside the kit root (../) is unowned: every target', () => {
    expect(names(['../bun.lock'])).toEqual(['api', 'web', 'client'])
    expect(names(['apps/web/a.astro', '../../.github/ci.yml'])).toEqual(['api', 'web', 'client'])
    const c = configSchema.parse({
      name: 'x',
      targets: { root: { kind: 'custom', dir: '.' }, any: { kind: 'vite', dir: 'a', paths: ['**'] } },
    })
    expect(touches(root, c.targets.any!, ['../x.ts'], c)).toBe(false)
    expect(names(['../x.ts'], c)).toEqual(['root', 'any'])
  })
  test('a file no target owns (lockfile, CI, root config) affects every target', () => {
    expect(names(['bun.lock'])).toEqual(['api', 'web', 'client'])
    expect(names(['.github/workflows/ci.yml'])).toEqual(['api', 'web', 'client'])
    expect(names(['apps/web/a.astro', 'kit.config.ts'])).toEqual(['api', 'web', 'client'])
  })
  test('nothing changed affects nothing', () => {
    expect(names([])).toEqual([])
  })
  test('a target at the repo root is always affected but owns no file', () => {
    const c = configSchema.parse({
      name: 'x',
      targets: { root: { kind: 'custom', dir: '.' }, api: { kind: 'worker', dir: 'apps/api' } },
    })
    expect(names(['apps/api/a.ts'], c)).toEqual(['root', 'api'])
    expect(names(['bun.lock'], c)).toEqual(['root', 'api'])
  })
  test('touches: dir or paths; no files touch nothing', () => {
    const t = shared.targets.api!
    expect(touches(root, t, ['apps/api/a.ts'], shared)).toBe(true)
    expect(touches(root, t, ['packages/shared/x.ts'], shared)).toBe(true)
    expect(touches(root, t, ['packages/other/x.ts'], shared)).toBe(false)
    expect(touches(root, t, [], shared)).toBe(false)
  })
  test('staged: paths select the target too; the file list the tools get is unchanged', () => {
    const c = configSchema.parse({
      name: 'x',
      workspace: { lint: 'biome check' },
      toolchain: { root: 'apps/client' },
      targets: {
        web: { kind: 'astro', dir: 'apps/web', paths: ['packages/ui'] },
        client: { kind: 'kotlin', dir: 'apps/client', paths: ['shared-kt/**'] },
      },
    })
    const groups = planVerbs(root, c, ['lint', 'build'], { staged: ['packages/ui/Button.tsx'] })
    expect(groups.map((g) => g.title)).toEqual(['workspace', 'web'])
    expect(groups[0]!.commands[0]!.cmd.slice(-1)).toEqual(['packages/ui/Button.tsx'])
    expect(groups[1]!.commands[0]!.cmd).toEqual(['bun', 'run', 'build'])
    // ktlint runs in the toolchain root: a staged file outside it selects the target but is not passed.
    const kt = planVerbs(root, c, ['lint'], { staged: ['shared-kt/A.kt', 'apps/client/B.kt'] })
    expect(kt.find((g) => g.title === 'client')!.commands[0]!.cmd).toEqual(['ktlint', '--relative', 'B.kt'])
    expect(planVerbs(root, c, ['lint'], { staged: ['shared-kt/A.kt'] }).map((g) => g.title)).toEqual([
      'workspace',
    ])
  })
  test('ktlintPatterns skips what git ignores', () => {
    expect(ktlintPatterns([])).toEqual(KTLINT_PATTERNS)
    expect(
      ktlintPatterns(['scratchpad/', 'app/build/', 'node_modules/', '.env', 'gen/Out.kt', 'a/.gradle/']),
    ).toEqual([...KTLINT_PATTERNS, '!scratchpad/**', '!gen/Out.kt', '!a/.gradle/**'])
  })
  test('staged: a file no target owns does not fan out to every target', () => {
    expect(planVerbs(root, shared, ['lint'], { staged: ['bun.lock'] }).map((g) => g.title)).toEqual([])
    expect(planVerbs(root, config, ['lint'], { staged: ['bun.lock'] }).map((g) => g.title)).toEqual([
      'workspace',
    ])
  })

  test('planVerbs: only affected targets, workspace whenever anything changed', () => {
    const titles = (affected: string[], targets?: string[]) =>
      planVerbs(root, config, ['lint', 'build'], { affected, targets }).map((g) => g.title)
    expect(titles(['apps/web/src/a.astro'])).toEqual(['workspace', 'web'])
    expect(titles(['apps/client/a.kt'])).toEqual(['workspace', 'client'])
    expect(titles(['bun.lock'])).toEqual(['workspace', 'api', 'web', 'client'])
    expect(titles([])).toEqual([])
  })
  test('planVerbs: named targets and affected intersect', () => {
    const titles = (affected: string[], targets: string[]) =>
      planVerbs(root, config, ['lint', 'build'], { affected, targets }).map((g) => g.title)
    expect(titles(['apps/web/a.astro', 'apps/client/a.kt'], ['client'])).toEqual(['client'])
    expect(titles(['apps/web/a.astro'], ['client'])).toEqual([])
    expect(titles(['apps/client/a.kt'], ['web'])).toEqual(['workspace'])
  })
  test('planVerbs: no file list reaches the tools', () => {
    const [workspace] = planVerbs(root, config, ['lint'], { affected: ['apps/web/a.astro'] })
    expect(workspace!.commands.at(-1)!.cmd).toEqual(['sh', '-c', 'biome check .'])
  })
})

describe('config', () => {
  test('paths is a list of strings', () => {
    const t = { kind: 'worker', dir: 'apps/api' }
    expect(
      configSchema.safeParse({ name: 'x', targets: { a: { ...t, paths: ['packages/x'] } } }).success,
    ).toBe(true)
    expect(configSchema.safeParse({ name: 'x', targets: { a: { ...t, paths: 'packages/x' } } }).success).toBe(
      false,
    )
  })
  test('d1 target must exist', () => {
    const r = configSchema.safeParse({ name: 'x', cloudflare: { d1: { db: { name: 'd', target: 'nope' } } } })
    expect(r.success).toBe(false)
  })
  test('"workspace" is reserved', () => {
    expect(
      configSchema.safeParse({ name: 'x', targets: { workspace: { kind: 'custom', dir: '.' } } }).success,
    ).toBe(false)
  })
  test('a service cannot take the name of a kit release command', () => {
    const svc = { versionKey: 'k', deploy: 'kit deploy api' }
    for (const name of ['ios', 'android', 'certs', 'status', 'promote', 'rollout', 'metadata', 'rollback']) {
      expect(configSchema.safeParse({ name: 'x', release: { services: { [name]: svc } } }).success).toBe(
        false,
      )
    }
    expect(configSchema.safeParse({ name: 'x', release: { services: { api: svc } } }).success).toBe(true)
  })
  test('every `kit release <name>` built-in is a reserved service name', () => {
    const names = new Set(builtins.filter((b) => b.path[0] === 'release').map((b) => b.path[1]))
    // oxlint-disable-next-line typescript/require-array-sort-compare -- plain strings, default order on both sides
    expect([...names].sort()).toEqual([...RESERVED_SERVICE_NAMES].sort())
  })
})

describe('--module and --platform', () => {
  const toolchain = configSchema.parse({
    name: 'x',
    toolchain: { root: '.' },
    workspace: { prepare: 'bun run codegen' },
    targets: {
      app: { kind: 'kotlin', dir: '.', test: './kotlin test --exclude-module web' },
      api: { kind: 'worker', dir: 'apps/api' },
    },
  })
  const gradle = configSchema.parse({
    name: 'x',
    gradle: { root: 'apps/client' },
    targets: {
      client: { kind: 'gradle', dir: 'apps/client', build: 'assembleDebug' },
      api: { kind: 'worker', dir: 'apps/api' },
    },
  })
  const cmd = (c: typeof toolchain, target: string, verb: 'build' | 'test', opts: object) =>
    targetCommands(root, c, target, verb, opts)![0]!.cmd.slice(1)

  test('toolchain: passed to ./kotlin, a directory named by its basename, the override skipped', () => {
    expect(cmd(toolchain, 'app', 'build', { modules: ['core'], platforms: ['jvm'] })).toEqual([
      'build',
      '-m',
      'core',
      '-p',
      'jvm',
    ])
    expect(cmd(toolchain, 'app', 'test', { modules: ['mobile/android', 'core'] })).toEqual([
      'test',
      '-m',
      'android',
      '-m',
      'core',
    ])
    expect(cmd(toolchain, 'app', 'test', { platforms: ['jvm'], extra: ['--include-classes', 'A*'] })).toEqual(
      ['test', '-p', 'jvm', '--include-classes', 'A*'],
    )
  })

  test('gradle: project-path tasks, one per module and platform', () => {
    expect(cmd(gradle, 'client', 'build', { modules: ['core'] })).toEqual([':core:build'])
    expect(cmd(gradle, 'client', 'test', { modules: ['core', ':libs:data'], platforms: ['jvm'] })).toEqual([
      ':core:jvmTest',
      ':libs:data:jvmTest',
    ])
    expect(
      cmd(gradle, 'client', 'build', { modules: ['libs/data'], platforms: ['jvm', 'iosArm64'] }),
    ).toEqual([':libs:data:compileKotlinJvm', ':libs:data:compileKotlinIosArm64'])
    expect(cmd(gradle, 'client', 'test', { platforms: ['android'] })).toEqual(['testAndroidHostTest'])
    expect(cmd(gradle, 'client', 'build', { platforms: ['android'] })).toEqual(['compileAndroidMain'])
  })

  test('without either flag the override still wins', () => {
    expect(cmd(gradle, 'client', 'build', {})).toEqual(['assembleDebug'])
    expect(cmd(gradle, 'client', 'build', { modules: [], platforms: [] })).toEqual(['assembleDebug'])
  })

  test('nativeTargets: every gradle or kotlin target, or the named ones', () => {
    expect(nativeTargets(toolchain)).toEqual(['app'])
    expect(nativeTargets(gradle, ['client'])).toEqual(['client'])
    expect(() => nativeTargets(gradle, ['api'])).toThrow(/not api/)
    expect(() => nativeTargets(gradle, ['workspace'])).toThrow(/not workspace/)
    const js = configSchema.parse({ name: 'x', targets: { api: { kind: 'worker', dir: 'apps/api' } } })
    expect(() => nativeTargets(js)).toThrow(/need a gradle or kotlin/)
    // Unknown names are selectTargets' error.
    expect(nativeTargets(gradle, ['nope'])).toEqual(['nope'])
  })

  test('a scoped plan runs only the native targets, without the workspace', () => {
    const groups = planVerbs(root, toolchain, ['test'], {
      targets: nativeTargets(toolchain),
      modules: ['core'],
    })
    expect(groups.map((g) => g.title)).toEqual(['app'])
  })
})

describe('workspace verbs replace the script-first default', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'kit-ws-'))
  afterAll(() => rmSync(tmp, { recursive: true, force: true }))
  const scripts = { lint: 'x', format: 'x', typecheck: 'x', test: 'x' }
  for (const dir of ['w', 'v', 'a']) {
    mkdirSync(join(tmp, dir), { recursive: true })
    writeFileSync(join(tmp, dir, 'package.json'), JSON.stringify({ scripts }))
  }
  const make = (workspace: object, extra: object = {}) =>
    configSchema.parse({
      name: 'x',
      workspace,
      targets: {
        w: { kind: 'worker', dir: 'w', ...extra },
        v: { kind: 'vite', dir: 'v' },
        a: { kind: 'astro', dir: 'a' },
      },
    })
  test('without a workspace command the scripts run', () => {
    expect(targetCommands(tmp, make({}), 'w', 'lint')![0]!.cmd).toEqual(['bun', 'run', 'lint'])
  })
  test('a workspace verb silences that verb only', () => {
    const c = make({ lint: 'biome check', typecheck: 'tsc -b' })
    for (const n of ['w', 'v', 'a']) {
      expect(targetCommands(tmp, c, n, 'typecheck')).toBeUndefined()
    }
    expect(targetCommands(tmp, c, 'w', 'lint')).toBeUndefined()
    expect(targetCommands(tmp, c, 'v', 'lint')).toBeUndefined()
    expect(targetCommands(tmp, c, 'w', 'test')![0]!.cmd).toEqual(['bun', 'run', 'test'])
  })
  test('workspace: false does not count', () => {
    expect(targetCommands(tmp, make({ lint: false }), 'w', 'lint')![0]!.cmd).toEqual(['bun', 'run', 'lint'])
  })
  test('an explicit target value still runs', () => {
    const c = make({ lint: 'biome check' }, { lint: 'eslint .' })
    expect(targetCommands(tmp, c, 'w', 'lint')![0]!.cmd).toEqual(['sh', '-c', 'eslint .'])
  })
  test('astro: workspace.lint leaves nothing to lint, the typecheck script still runs', () => {
    const c = make({ lint: 'biome check' })
    expect(targetCommands(tmp, c, 'a', 'lint')).toBeUndefined()
    expect(targetCommands(tmp, c, 'a', 'typecheck')![0]!.cmd).toEqual(['bun', 'run', 'typecheck'])
    expect(targetCommands(tmp, make({ typecheck: 'tsc -b' }), 'a', 'typecheck')).toBeUndefined()
  })
})

describe('affected: workspace dependencies', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'kit-wsaff-'))
  afterAll(() => rmSync(tmp, { recursive: true, force: true }))
  const put = (rel: string, data: object) => {
    mkdirSync(join(tmp, rel), { recursive: true })
    writeFileSync(join(tmp, rel, 'package.json'), JSON.stringify(data))
  }
  put('.', {
    name: 'root',
    workspaces: ['apps/*', 'packages/*', '!packages/hidden'],
    dependencies: { '@x/rootdep': '*' },
  })
  writeFileSync(join(tmp, 'bun.lock'), '')
  put('apps/web', { name: 'web', dependencies: { '@x/ui': 'workspace:*', '@x/rootdep': '*' } })
  put('apps/api', { name: 'api', devDependencies: { '@x/db': '*' } })
  put('packages/ui', { name: '@x/ui', dependencies: { '@x/core': 'workspace:*' } })
  put('packages/core', { name: '@x/core', dependencies: { '@x/ui': 'workspace:*' } })
  put('packages/db', { name: '@x/db' })
  put('packages/rootdep', { name: '@x/rootdep' })
  put('packages/hidden', { name: '@x/hidden' })
  const make = (affected: unknown, extra: object = {}, web: object = {}) =>
    configSchema.parse({
      name: 'x',
      ...(affected === undefined ? {} : { affected: { dependencies: affected } }),
      targets: {
        web: { kind: 'astro', dir: 'apps/web', ...web, ...extra },
        api: { kind: 'worker', dir: 'apps/api', ...extra },
      },
    })
  const names = (files: string[], c = make(undefined)) => affectedTargets(tmp, c, files)
  const strict = { affected: { unclaimed: false } }

  test('default: selects exactly what it selected without the feature when no target opts out', () => {
    for (const f of [
      'packages/ui/a.ts',
      'packages/db/a.ts',
      'packages/rootdep/a.ts',
      'packages/hidden/a.ts',
    ]) {
      expect(names([f])).toEqual(names([f], make(false)))
      expect(names([f])).toEqual(['web', 'api'])
    }
  })
  test('default: a dependency selects its dependents for unclaimed: false targets, whatever the spec', () => {
    const c = make(undefined, strict)
    expect(names(['packages/ui/a.ts'], c)).toEqual(['web'])
    expect(names(['packages/core/a.ts'], c)).toEqual(['web'])
    // `"@x/db": "*"` is a workspace link too.
    expect(names(['packages/db/a.ts'], c)).toEqual(['api'])
    expect(names(['packages/hidden/a.ts'], c)).toEqual([])
    expect(names(['packages/ui/a.ts'], make(false, strict))).toEqual([])
  })
  test("'claim': only dependents are selected, through a cycle and a plain version spec", () => {
    const c = make('claim')
    expect(names(['packages/ui/a.ts'], c)).toEqual(['web'])
    expect(names(['packages/core/a.ts'], c)).toEqual(['web'])
    expect(names(['packages/db/a.ts'], c)).toEqual(['api'])
  })
  test("'claim': a package nothing depends on, or the root manifest depends on, selects every target", () => {
    const c = make('claim')
    expect(names(['packages/hidden/a.ts'], c)).toEqual(['web', 'api'])
    expect(names(['packages/rootdep/a.ts'], c)).toEqual(['web', 'api'])
  })
  test("'claim': a ! entry in paths still excludes a derived dir", () => {
    const c = make('claim', {}, { paths: ['!packages/core'] })
    expect(names(['packages/core/a.ts'], c)).toEqual([])
    expect(names(['packages/ui/a.ts'], c)).toEqual(['web'])
  })
  test('false is off', () => {
    expect(names(['packages/ui/a.ts'], make(false))).toEqual(['web', 'api'])
    expect(names(['packages/ui/a.ts'], make(false, strict))).toEqual([])
  })
  test('--staged selects by derived dirs in every mode but false', () => {
    for (const mode of [undefined, 'claim'] as const) {
      const c = make(mode)
      expect(touches(tmp, c.targets.web!, ['packages/ui/a.ts'], c)).toBe(true)
      expect(touches(tmp, c.targets.web!, ['packages/db/a.ts'], c)).toBe(false)
    }
    const off = make(false)
    expect(touches(tmp, off.targets.web!, ['packages/ui/a.ts'], off)).toBe(false)
  })
  test('a target at the repo root derives nothing', () => {
    const c = configSchema.parse({
      name: 'x',
      affected: { dependencies: 'claim' },
      targets: { all: { kind: 'custom', dir: '.' }, web: { kind: 'astro', dir: 'apps/web' } },
    })
    expect(names(['packages/ui/a.ts'], c)).toEqual(['all', 'web'])
  })
})

describe('dev: watch and ready in the schema', () => {
  const parse = (dev: unknown) =>
    configSchema.safeParse({ name: 'x', targets: { api: { kind: 'worker', dir: 'api', dev } } })

  test('accepts watch, with and without ready', () => {
    expect(parse({ watch: 'tsc -w' }).success).toBe(true)
    expect(parse({ watch: ['a', 'b'], ready: { file: 'dist/x', timeout: 30 } }).success).toBe(true)
    expect(parse({ run: 'node dist', watch: 'tsc -w', ready: { line: 'done \\d+' } }).success).toBe(true)
  })
  test('rejects ready without watch', () => {
    const r = parse({ ready: { file: 'x' } })
    expect(r.success).toBe(false)
    expect(JSON.stringify(r.error?.issues)).toContain('ready needs watch')
  })
  test('rejects ready with both or neither of file and line', () => {
    expect(parse({ watch: 'w', ready: { file: 'x', line: 'y' } }).success).toBe(false)
    expect(parse({ watch: 'w', ready: {} }).success).toBe(false)
    expect(parse({ watch: 'w', ready: { timeout: 3 } }).success).toBe(false)
  })
  test('rejects a line that is not a regex, a bad timeout and unknown keys', () => {
    expect(parse({ watch: 'w', ready: { line: '(' } }).success).toBe(false)
    expect(parse({ watch: 'w', ready: { file: 'x', timeout: 0 } }).success).toBe(false)
    expect(parse({ watch: 'w', ready: { file: 'x', wait: 1 } }).success).toBe(false)
  })
  test('rejects watch with run: false', () => {
    expect(parse({ run: false, watch: 'w' }).success).toBe(false)
  })
  test('other verbs do not take watch', () => {
    const r = configSchema.safeParse({
      name: 'x',
      targets: { api: { kind: 'worker', dir: 'api', build: { watch: 'w' } } },
    })
    expect(r.success).toBe(false)
  })
})

describe('workspace lint and format with files', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'kit-wsfiles-'))
  afterAll(() => rmSync(tmp, { recursive: true, force: true }))
  mkdirSync(join(tmp, 'w'), { recursive: true })
  writeFileSync(
    join(tmp, 'w/package.json'),
    JSON.stringify({ scripts: { lint: 'x', format: 'x', typecheck: 'x' } }),
  )
  const make = (workspace: object) =>
    configSchema.parse({ name: 'x', workspace, targets: { w: { kind: 'vite', dir: 'w' } } })
  const kt = { run: 'ktlint', files: ['**/*.kt'] }
  const wsCmds = (c: ReturnType<typeof make>, verb: 'lint' | 'format', staged?: string[]) =>
    planVerbs(tmp, c, [verb], { staged }).find((g) => g.title === 'workspace')?.commands ?? []

  test('--staged passes only the matching files', () => {
    const [cmd] = wsCmds(make({ lint: kt }), 'lint', ['a/X.kt', 'w/a.ts', 'b/Y.kt'])
    expect(cmd!.cmd).toEqual(['sh', '-c', 'ktlint "$@"', 'sh', 'a/X.kt', 'b/Y.kt'])
  })
  test('--staged with no matching file skips the command', () => {
    expect(wsCmds(make({ format: kt }), 'format', ['w/a.ts'])).toEqual([])
  })
  test('a root-level Foo.kt matches **/*.kt', () => {
    const [cmd] = wsCmds(make({ lint: kt }), 'lint', ['Foo.kt'])
    expect(cmd!.cmd.slice(-1)).toEqual(['Foo.kt'])
  })
  test('dirs and ! exclusions work in files', () => {
    const c = make({ lint: { run: 'tool', files: ['src', '!src/gen'] } })
    const [cmd] = wsCmds(c, 'lint', ['src/a.ts', 'src/gen/b.ts', 'other/c.ts'])
    expect(cmd!.cmd.slice(-1)).toEqual(['src/a.ts'])
  })
  test('without --staged the command runs as written', () => {
    const [cmd] = wsCmds(make({ lint: kt }), 'lint')
    expect(cmd!.cmd).toEqual(['sh', '-c', 'ktlint'])
  })
  test('with files the targets keep their own scripts; the string form still silences them', () => {
    expect(targetCommands(tmp, make({ format: kt }), 'w', 'format')![0]!.cmd).toEqual([
      'bun',
      'run',
      'format',
    ])
    expect(targetCommands(tmp, make({ format: 'ktlint -F' }), 'w', 'format')).toBeUndefined()
    // `{ run }` without `files` is the string form.
    expect(targetCommands(tmp, make({ format: { run: 'ktlint -F' } }), 'w', 'format')).toBeUndefined()
  })
  test('the schema rejects an empty files list and unknown keys', () => {
    const bad = (lint: unknown) => configSchema.safeParse({ name: 'x', workspace: { lint } }).success
    expect(bad({ run: 'x', files: [] })).toBe(false)
    expect(bad({ run: 'x', glob: ['a'] })).toBe(false)
    expect(bad({ files: ['a'] })).toBe(false)
    expect(bad({ run: ['a', 'b'], files: ['a'] })).toBe(true)
  })
})
