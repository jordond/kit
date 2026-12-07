import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import * as zod from 'zod'
import pkg from '../../package.json' with { type: 'json' }
import { registerSelf } from '../../src/config/load'
import { configSchema } from '../../src/config/schema'
import {
  baseTsconfig,
  baseTsconfigPath,
  fallbackTsconfig,
  isKitTarget,
  KIT_TARGET,
  KIT_TSCONFIG_FILE,
  kitTargetCommands,
  kitToolsInstall,
  missingKitTools,
  parseTsconfig,
  pinsZod,
  presetPath,
  tsconfigRepeatsBase,
  viteConfigRepeatsPreset,
  withKitTarget,
} from '../../src/lib/kit-target'
import { affectedTargets, planVerbs } from '../../src/lib/targets'
import preset, { fmt, lint } from '../../src/vite'
import * as kitZod from '../../src/zod'

const KIT = resolve(import.meta.dir, '../..')
const config = (targets: Record<string, unknown> = {}) => configSchema.parse({ name: 'x', targets })

let root = ''
const cache = process.env.KIT_CACHE_DIR

/** Write repo files; a path ending in `/` is a directory. */
function put(files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    if (path.endsWith('/')) mkdirSync(join(root, path), { recursive: true })
    else {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
  }
}

/** The tools as an install leaves them: binaries in `.kit/node_modules/.bin`. */
const tools = (...bins: string[]) =>
  put(Object.fromEntries(bins.map((b) => [`.kit/node_modules/.bin/${b}`, ''])))

const plan = (verbs: Parameters<typeof planVerbs>[2], targets: string[] = [KIT_TARGET]) =>
  planVerbs(root, withKitTarget(root, config()), verbs, { targets }).map((g) => ({
    title: g.title,
    commands: g.commands.map((c) => c.cmd.join(' ').replaceAll(root, '<root>').replaceAll(KIT, '<kit>')),
  }))

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'kit-target-')))
  process.env.KIT_CACHE_DIR = join(root, '.cache')
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  if (cache === undefined) delete process.env.KIT_CACHE_DIR
  else process.env.KIT_CACHE_DIR = cache
})

describe('what kit ships', () => {
  test('package.json exports the tsconfig, zod and the Vite+ preset, and ships config/', () => {
    expect(pkg.exports['./tsconfig.json']).toBe('./config/tsconfig.json')
    expect(pkg.exports['./zod']).toEqual({ types: './dist/zod.d.ts', default: './dist/zod.js' })
    expect(pkg.exports['./vite']).toEqual({ types: './dist/vite.d.ts', default: './dist/vite.js' })
    expect(pkg.files).toContain('config')
    expect(existsSync(join(KIT, pkg.exports['./tsconfig.json']))).toBe(true)
  })

  test('the tools behind the kit target are optional peers: a repo without .kit code installs none', () => {
    for (const name of ['typescript', 'vite-plus', '@types/bun'] as const) {
      expect(pkg.peerDependencies[name]).toBeDefined()
      expect(pkg.peerDependenciesMeta[name]).toEqual({ optional: true })
    }
  })

  test('the base tsconfig: strict Bun code, files named relative to the config that extends it', () => {
    expect(baseTsconfigPath()).toBe(join(KIT, 'config/tsconfig.json'))
    const base = baseTsconfig()
    expect(base.compilerOptions).toMatchObject({
      target: 'ES2022',
      moduleResolution: 'Bundler',
      strict: true,
      noUncheckedIndexedAccess: true,
      verbatimModuleSyntax: true,
      types: ['bun'],
      noEmit: true,
    })
    expect(base.include).toEqual(
      ['commands', 'preflights', 'test', 'kit.config.ts'].map((p) => `\${configDir}/${p}`),
    )
  })

  test('@jordond/kit/zod is the zod kit parses the config with', async () => {
    expect(kitZod.z).toBe(zod.z)
    expect(kitZod.default).toBe(zod.z)
    registerSelf()
    const mod = (await import('@jordond/kit/zod' as string)) as typeof zod
    expect(mod.z).toBe(zod.z)
  })

  test('the Vite+ preset: plain values vp loads as a config', () => {
    expect(preset).toEqual({ fmt, lint })
    expect(fmt).toEqual({ printWidth: 120, singleQuote: true, semi: false, trailingComma: 'all' })
    expect(lint).toEqual({ options: { typeAware: true, typeCheck: true } })
    expect(readFileSync(join(KIT, 'src/vite.ts'), 'utf8')).not.toMatch(/^import /m)
    expect(existsSync(presetPath())).toBe(true)
  })
})

describe('withKitTarget', () => {
  test('.kit/ with commands, preflights or tests gets the target, after the declared ones', () => {
    for (const dir of ['commands', 'preflights', 'test']) {
      rmSync(join(root, '.kit'), { recursive: true, force: true })
      put({ [`.kit/${dir}/`]: '' })
      const c = withKitTarget(root, config({ api: { kind: 'worker', dir: 'apps/api' } }))
      expect(Object.keys(c.targets)).toEqual(['api', KIT_TARGET])
      expect(c.targets[KIT_TARGET]).toEqual({ kind: 'custom', dir: '.kit' })
      expect(isKitTarget(c.targets[KIT_TARGET]!)).toBe(true)
    }
  })

  test('no code under .kit/: no target', () => {
    put({ '.kit/kit.config.ts': '', '.kit/package.json': '{}' })
    const c = config()
    expect(withKitTarget(root, c)).toBe(c)
  })

  test('a declared `kit` target wins, and so does any target over .kit/', () => {
    put({ '.kit/commands/': '' })
    const named = config({ kit: { kind: 'custom', dir: '.kit', lint: 'vp lint' } })
    expect(withKitTarget(root, named)).toBe(named)
    expect(isKitTarget(named.targets.kit!)).toBe(false)
    const elsewhere = config({ tooling: { kind: 'custom', dir: './.kit/' } })
    expect(withKitTarget(root, elsewhere)).toBe(elsewhere)
  })
})

describe('the kit target commands', () => {
  test('no config in .kit/: tsc with the tsconfig kit writes, vp with the preset', () => {
    put({ '.kit/commands/hello.ts': '' })
    tools('tsc', 'vp')
    const fallback = fallbackTsconfig(root)
    expect(plan(['lint', 'typecheck'])).toEqual([
      {
        title: KIT_TARGET,
        commands: [
          `<root>/.kit/node_modules/.bin/vp lint -c <kit>/dist/vite.js --tsconfig ${fallback.path.replace(root, '<root>')}`,
          '<root>/.kit/node_modules/.bin/vp fmt --check -c <kit>/dist/vite.js',
          `<root>/.kit/node_modules/.bin/tsc --noEmit -p ${fallback.path.replace(root, '<root>')}`,
        ].map((c) => c.replace('<kit>/dist/vite.js', presetPath().replace(KIT, '<kit>'))),
      },
    ])
    expect(plan(['format'])[0]!.commands).toEqual([
      `<root>/.kit/node_modules/.bin/vp fmt -c ${presetPath().replace(KIT, '<kit>')}`,
    ])
    // The tsconfig kit wrote: the base, this repo's files, and where its type packages are.
    expect(JSON.parse(readFileSync(fallback.path, 'utf8'))).toEqual({
      extends: baseTsconfigPath(),
      compilerOptions: { typeRoots: [join(root, '.kit/node_modules/@types')] },
      include: ['commands', 'preflights', 'test', 'kit.config.ts'].map((p) => join(root, '.kit', p)),
    })
  })

  test("the repo's own tsconfig.json and vite.config.ts are used as they are", () => {
    put({
      '.kit/commands/hello.ts': '',
      '.kit/tsconfig.json': KIT_TSCONFIG_FILE,
      '.kit/vite.config.ts': 'export default {}\n',
    })
    tools('tsc', 'vp')
    expect(plan(['lint', 'typecheck', 'format'])[0]!.commands).toEqual([
      '<root>/.kit/node_modules/.bin/vp lint',
      '<root>/.kit/node_modules/.bin/vp fmt --check',
      '<root>/.kit/node_modules/.bin/tsc --noEmit -p tsconfig.json',
      '<root>/.kit/node_modules/.bin/vp fmt',
    ])
    expect(existsSync(fallbackTsconfig(root).path)).toBe(false)
  })

  test('one of the two: each is decided alone', () => {
    put({ '.kit/commands/hello.ts': '', '.kit/tsconfig.json': KIT_TSCONFIG_FILE })
    tools('tsc', 'vp')
    expect(plan(['lint', 'typecheck'])[0]!.commands).toEqual([
      `<root>/.kit/node_modules/.bin/vp lint -c ${presetPath().replace(KIT, '<kit>')}`,
      `<root>/.kit/node_modules/.bin/vp fmt --check -c ${presetPath().replace(KIT, '<kit>')}`,
      '<root>/.kit/node_modules/.bin/tsc --noEmit -p tsconfig.json',
    ])
  })

  test('commands run in .kit/, and `--` arguments reach them', () => {
    put({ '.kit/commands/hello.ts': '', '.kit/tsconfig.json': KIT_TSCONFIG_FILE })
    tools('tsc')
    const [cmd] = kitTargetCommands(root, 'typecheck', ['--pretty'])
    expect(cmd).toMatchObject({ title: 'tsc --noEmit', cwd: join(root, '.kit') })
    expect(cmd!.cmd.slice(1)).toEqual(['--noEmit', '-p', 'tsconfig.json', '--pretty'])
  })

  test('KIT_DEV: tsc sees the checkout’s built types, the repo’s own config kept', () => {
    put({
      '.kit/commands/hello.ts': '',
      '.kit/tsconfig.json':
        '{ "extends": "@jordond/kit/tsconfig.json", "compilerOptions": { "paths": { "zod": ["./z.ts"] } } }',
    })
    tools('tsc')
    // A kit checkout with a build: only its dist/*.d.ts matter.
    const checkout = join(root, 'kit-checkout')
    mkdirSync(join(checkout, 'dist'), { recursive: true })
    writeFileSync(join(checkout, 'dist/index.d.ts'), '')
    const before = process.env.KIT_DEV
    process.env.KIT_DEV = checkout
    try {
      const [cmd] = kitTargetCommands(root, 'typecheck')
      const path = cmd!.cmd[3]!
      expect(path).toEndWith('tsconfig.dev.json')
      const dev = JSON.parse(readFileSync(path, 'utf8'))
      expect(dev.extends).toBe(join(root, '.kit/tsconfig.json'))
      expect(dev.compilerOptions.paths).toEqual({
        zod: ['./z.ts'],
        '@jordond/kit': [join(checkout, 'dist/index.d.ts')],
        '@jordond/kit/vite': [join(checkout, 'dist/vite.d.ts')],
        '@jordond/kit/zod': [join(checkout, 'dist/zod.d.ts')],
      })
      expect(dev.include).toContain(join(root, '.kit/kit.config.ts'))
      tools('tsc', 'vp')
      const lint = kitTargetCommands(root, 'lint')[0]!.cmd
      // The linter finds each file's tsconfig itself: its compiler diagnostics are off, tsc has them.
      expect(readFileSync(lint[lint.indexOf('-c') + 1]!, 'utf8')).toContain('typeCheck: false')
      // A checkout without a build: the repo's config as it is.
      rmSync(join(checkout, 'dist'), { recursive: true })
      expect(kitTargetCommands(root, 'typecheck')[0]!.cmd[3]).toBe('tsconfig.json')
    } finally {
      if (before === undefined) delete process.env.KIT_DEV
      else process.env.KIT_DEV = before
    }
  })

  test('tools in the root node_modules serve a .kit/ of a root install', () => {
    put({ '.kit/commands/hello.ts': '', 'package.json': '{}', 'node_modules/.bin/tsc': '' })
    expect(kitTargetCommands(root, 'typecheck')[0]!.cmd[0]).toBe(join(root, 'node_modules/.bin/tsc'))
    expect(missingKitTools(root)).toEqual(['vite-plus'])
    expect(kitToolsInstall(root, ['vite-plus'])).toBe('bun add -d vite-plus')
  })

  test('a workspace lint covers .kit/: vite-plus is not missing, typescript still is', () => {
    put({ '.kit/commands/hello.ts': '', '.kit/package.json': '{}', '.kit/node_modules/': '' })
    expect(missingKitTools(root, { workspace: { lint: 'bunx biome check .' } })).toEqual(['typescript'])
    expect(missingKitTools(root, { workspace: { lint: false } })).toEqual(['typescript', 'vite-plus'])
    // A workspace lint for some files only does not stand in for vite-plus.
    const some = { workspace: { lint: { run: 'ktlint', files: ['**/*.kt'] } } }
    expect(missingKitTools(root, some)).toEqual(['typescript', 'vite-plus'])
    expect(missingKitTools(root, { workspace: { lint: { run: 'biome check' } } })).toEqual(['typescript'])
  })

  test('a tool the repo does not have plans nothing, and the hint names the install', () => {
    put({ '.kit/commands/hello.ts': '', '.kit/package.json': '{}', '.kit/node_modules/': '' })
    expect(plan(['lint', 'typecheck', 'format'])).toEqual([])
    expect(missingKitTools(root)).toEqual(['typescript', 'vite-plus'])
    expect(kitToolsInstall(root, ['typescript', 'vite-plus'])).toBe(
      'cd .kit && bun add -d typescript vite-plus @types/bun',
    )
  })

  test('a clone not installed yet: declared tools are planned, behind the install', () => {
    put({
      '.kit/commands/hello.ts': '',
      '.kit/tsconfig.json': KIT_TSCONFIG_FILE,
      '.kit/package.json': JSON.stringify({ devDependencies: { '@jordond/kit': '^1', typescript: '^7' } }),
    })
    expect(missingKitTools(root)).toEqual(['vite-plus'])
    expect(plan(['lint', 'typecheck'])).toEqual([
      { title: 'install', commands: ['bun install'] },
      { title: KIT_TARGET, commands: ['<root>/.kit/node_modules/.bin/tsc --noEmit -p tsconfig.json'] },
    ])
  })

  test('test: `bun test` only when there is a test file', () => {
    put({ '.kit/commands/hello.ts': '' })
    expect(plan(['test'])).toEqual([])
    put({ '.kit/test/hello.test.ts': '' })
    expect(plan(['test'])).toEqual([{ title: KIT_TARGET, commands: ['bun test'] }])
    expect(kitTargetCommands(root, 'test')[0]!.cwd).toBe(join(root, '.kit'))
  })

  test('build, dev and deploy are not its verbs', () => {
    put({ '.kit/commands/hello.ts': '', '.kit/test/a.test.ts': '' })
    tools('tsc', 'vp')
    for (const verb of ['build', 'dev', 'deploy'] as const) expect(kitTargetCommands(root, verb)).toEqual([])
  })

  test('an unnamed run includes it; the declared target of the same name is planned from config', () => {
    put({ '.kit/commands/hello.ts': '', '.kit/tsconfig.json': KIT_TSCONFIG_FILE })
    tools('tsc')
    expect(plan(['typecheck'], []).map((g) => g.title)).toEqual([KIT_TARGET])
    const own = config({ kit: { kind: 'custom', dir: '.kit', typecheck: 'tsc --noEmit' } })
    const groups = planVerbs(root, withKitTarget(root, own), ['typecheck'], { targets: [KIT_TARGET] })
    expect(groups.map((g) => g.commands.map((c) => c.cmd))).toEqual([[['sh', '-c', 'tsc --noEmit']]])
  })
})

describe('--affected', () => {
  const targets = { api: { kind: 'worker', dir: 'apps/api' } }
  const affected = (files: string[]) => {
    put({ '.kit/commands/': '' })
    return affectedTargets(root, withKitTarget(root, config(targets)), files)
  }

  test('a change to the repo commands affects only the kit target', () => {
    expect(affected(['.kit/commands/hello.ts'])).toEqual([KIT_TARGET])
    expect(affected(['apps/api/src/index.ts'])).toEqual(['api'])
  })

  test('the config and the kit pin stay unclaimed: every target is affected', () => {
    for (const file of ['.kit/kit.config.ts', '.kit/package.json', '.kit/bun.lock']) {
      expect(affected([file])).toEqual(['api', KIT_TARGET])
    }
  })
})

describe('a tsconfig that only repeats the base', () => {
  const base = baseTsconfig()
  const repeats = (text: string) => tsconfigRepeatsBase(parseTsconfig(text)!, base)

  test('the one-line form is not a repeat', () => {
    expect(repeats(KIT_TSCONFIG_FILE)).toBe(false)
  })

  test('the options spelled out, comments and letter case aside', () => {
    expect(
      repeats(`{
        // what kit ships
        "compilerOptions": {
          "target": "es2022", "moduleResolution": "bundler", "strict": true,
          "noUncheckedIndexedAccess": true, "verbatimModuleSyntax": true, "types": ["bun"], "noEmit": true,
        },
        "include": ["commands", "./preflights", "test/", "kit.config.ts"],
      }`),
    ).toBe(true)
  })

  test('extending the base and restating it', () => {
    expect(
      repeats('{ "extends": "@jordond/kit/tsconfig.json", "compilerOptions": { "strict": true } }'),
    ).toBe(true)
    expect(repeats('{ "extends": "@jordond/kit/tsconfig.json", "include": ["commands"] }')).toBe(true)
  })

  test("a zod pin alone does not make the file the repo's own", () => {
    const text = '{ "compilerOptions": { "strict": true, "paths": { "zod": ["./node_modules/zod"] } } }'
    expect(repeats(text)).toBe(true)
    expect(pinsZod(parseTsconfig(text)!)).toBe(true)
    expect(pinsZod(parseTsconfig(KIT_TSCONFIG_FILE)!)).toBe(false)
  })

  test('anything of its own keeps it', () => {
    expect(repeats('{ "compilerOptions": { "strict": false } }')).toBe(false)
    expect(repeats('{ "compilerOptions": { "strict": true, "jsx": "react-jsx" } }')).toBe(false)
    expect(repeats('{ "compilerOptions": { "paths": { "~/*": ["./commands/*"] } } }')).toBe(false)
    expect(repeats('{ "compilerOptions": { "strict": true }, "include": ["scripts"] }')).toBe(false)
    expect(repeats('{ "compilerOptions": { "strict": true }, "exclude": ["test"] }')).toBe(false)
    expect(
      repeats('{ "extends": "@tsconfig/bun/tsconfig.json", "compilerOptions": { "strict": true } }'),
    ).toBe(false)
  })

  test('a file that does not parse is left alone', () => {
    expect(parseTsconfig('{ nope')).toBeUndefined()
    expect(parseTsconfig('[]')).toBeUndefined()
  })
})

describe('a vite.config.ts that only repeats the preset', () => {
  const own = [{ name: 'vite-plus:vitest-resolver' }, [{ name: 'vite-plus:coverage-version-guard' }]]

  test('the preset, as written or through defineConfig', () => {
    expect(viteConfigRepeatsPreset({ ...preset }, preset)).toBe(true)
    expect(
      viteConfigRepeatsPreset(
        { fmt: { ...fmt }, lint: { options: { ...lint.options } }, plugins: own },
        preset,
      ),
    ).toBe(true)
    expect(viteConfigRepeatsPreset({ fmt: { ...fmt } }, preset)).toBe(true)
  })

  test('a changed setting, another block or a plugin of the repo keeps it', () => {
    expect(viteConfigRepeatsPreset({ ...preset, fmt: { ...fmt, printWidth: 100 } }, preset)).toBe(false)
    expect(
      viteConfigRepeatsPreset({ ...preset, lint: { ...lint, rules: { 'no-console': 'off' } } }, preset),
    ).toBe(false)
    expect(viteConfigRepeatsPreset({ ...preset, test: { include: ['test/**'] } }, preset)).toBe(false)
    expect(viteConfigRepeatsPreset({ ...preset, plugins: [...own, { name: 'mine' }] }, preset)).toBe(false)
    expect(viteConfigRepeatsPreset(undefined, preset)).toBe(false)
  })
})
