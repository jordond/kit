import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KitConfig } from '../../src/config/schema'
import { checkIosScheme, checkXcconfigOwnership as doctorCheck } from '../../src/lib/doctor/checks'
import {
  builtinPreflights,
  checkSwiftPMLinkage,
  checkXcconfigOwnership,
} from '../../src/lib/release/builtin-preflights'
import { ensureScheme, nativeTargets, schemeState, strayScheme } from '../../src/lib/release/scheme'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'kit-builtin-'))
  dirs.push(root)
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(root, p, '..'), { recursive: true })
    writeFileSync(join(root, p), text)
  }
  return root
}

const config = {
  gradle: { root: 'app' },
  release: {
    ios: {
      bundleIds: ['a.b'],
      project: 'app/ios/App.xcodeproj',
      scheme: 'App',
      output: 'out',
      xcconfig: 'app/ios/Configuration/Config.xcconfig',
    },
  },
} as unknown as KitConfig

const PBX = 'app/ios/App.xcodeproj/project.pbxproj'

describe('xcconfig ownership', () => {
  test('flags keys set in both, ignoring comments and unrelated keys', () => {
    const root = repo({
      [PBX]: '\t\t\t\tMARKETING_VERSION = 1.0;\n\t\t\t\t"INFOPLIST_KEY_X[sdk=ios*]" = y;\n',
      'app/ios/Configuration/Config.xcconfig':
        '// MARKETING_VERSION = 9\nMARKETING_VERSION = 2\nINFOPLIST_KEY_X = a\nOTHER = 1\n',
    })
    const msg = checkXcconfigOwnership(root, config)
    expect(msg).toContain('MARKETING_VERSION (Config.xcconfig)')
    expect(msg).toContain('INFOPLIST_KEY_X (Config.xcconfig)')
    expect(msg).not.toContain('OTHER')
  })

  test('clean when no overlap; not applicable without files', () => {
    const root = repo({ [PBX]: 'FOO = 1;', 'app/ios/Configuration/Config.xcconfig': 'BAR = 1\n' })
    expect(checkXcconfigOwnership(root, config)).toBeUndefined()
    expect(checkXcconfigOwnership(repo({}), config)).toBeUndefined()
  })

  test('doctor wrapper maps the problem to a check', () => {
    expect(doctorCheck(() => undefined).status).toBe('ok')
    expect(doctorCheck(() => 'clash').status).toBe('fail')
  })
})

describe('swiftpm linkage', () => {
  const LINK = 'app/ios/KotlinMultiplatformLinkedPackage'
  const files = {
    [`${LINK}/Package.swift`]: 'path: "subpackages/live_1_0"',
    [`${LINK}/subpackages/live_1_0/x`]: '',
    [`${LINK}/subpackages/dead_0_9/x`]: '',
  }

  test('registers by detection and honours swiftpmLinkage: false', async () => {
    const root = repo(files)
    expect(builtinPreflights(root, config).map((p) => p.skipFlag)).toEqual(['swiftpm-linkage'])
    const off = {
      ...config,
      release: { ...config.release, ios: { ...config.release!.ios!, swiftpmLinkage: false } },
    } as KitConfig
    expect(builtinPreflights(root, off)).toEqual([])
    expect(await checkSwiftPMLinkage(repo({}), config)).toBeUndefined()
  })

  test('prunes stale subpackages, passes when git is clean', async () => {
    const root = repo(files)
    const tasks: string[] = []
    const out = await checkSwiftPMLinkage(root, config, {
      gradle: async (t) => (tasks.push(t), 0),
      porcelain: async () => '',
    })
    expect(out).toBeUndefined()
    expect(tasks).toEqual([':shared:integrateLinkagePackage'])
    expect(existsSync(join(root, LINK, 'subpackages/dead_0_9'))).toBe(false)
    expect(existsSync(join(root, LINK, 'subpackages/live_1_0'))).toBe(true)
  })

  test('drift re-resolves the graph then fails with the diff', async () => {
    let resolved = 0
    const out = await checkSwiftPMLinkage(repo(files), config, {
      gradle: async () => 0,
      porcelain: async () => ' M app/ios/KotlinMultiplatformLinkedPackage/Package.swift\n',
      resolve: async () => {
        resolved++
      },
    })
    expect(out).toContain('not what')
    expect(out).toContain('Package.swift')
    expect(resolved).toBe(1)
  })

  test('a failing gradle task fails the check', async () => {
    const out = await checkSwiftPMLinkage(repo(files), config, { gradle: async () => 1 })
    expect(out).toContain('failed')
  })
})

describe('ios scheme', () => {
  // The shape the Kotlin toolchain writes: target "App", product "My App.app".
  const pbx = `
/* Begin PBXFileReference section */
\t\tA49CFD63DEA202D2D91DB9D3 /* My App.app */ = {isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = "My App.app"; sourceTree = BUILT_PRODUCTS_DIR; };
/* End PBXFileReference section */
/* Begin PBXNativeTarget section */
\t\tEBADC742E15BFA0F64A10094 /* App */ = {
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildPhases = (
\t\t\t\tB3FBF14248C09B7BDA6B5F77 /* Build Kotlin */,
\t\t\t);
\t\t\tname = App;
\t\t\tproductName = App;
\t\t\tproductReference = A49CFD63DEA202D2D91DB9D3 /* My App.app */;
\t\t\tproductType = "com.apple.product-type.application";
\t\t};
/* End PBXNativeTarget section */
`
  const SCHEME = 'app/ios/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme'

  test('reads the native targets and their products', () => {
    expect(nativeTargets(pbx)).toEqual([
      { id: 'EBADC742E15BFA0F64A10094', name: 'App', product: 'My App.app' },
    ])
  })

  test('writes the default scheme when the file is missing', () => {
    const root = repo({ [PBX]: pbx })
    expect(schemeState(root, config)).toMatchObject({ state: 'creatable', file: SCHEME })
    expect(existsSync(join(root, SCHEME))).toBe(false)
    expect(ensureScheme(root, config)?.state).toBe('creatable')
    const text = readFileSync(join(root, SCHEME), 'utf8')
    expect(text).toContain('BlueprintIdentifier = "EBADC742E15BFA0F64A10094"')
    expect(text).toContain('BuildableName = "My App.app"')
    expect(text).toContain('ReferencedContainer = "container:App.xcodeproj"')
    expect(text).toMatch(/<ArchiveAction\s+buildConfiguration = "Release"/)
    expect(schemeState(root, config)?.state).toBe('present')
  })

  test('never rewrites a scheme that exists', () => {
    const root = repo({ [PBX]: pbx, [SCHEME]: '<edited/>' })
    expect(ensureScheme(root, config)?.state).toBe('present')
    expect(readFileSync(join(root, SCHEME), 'utf8')).toBe('<edited/>')
  })

  test('no file and no target of that name: names the scheme and the file', () => {
    const root = repo({ [PBX]: pbx.replaceAll('name = App;', 'name = Other;') })
    const s = ensureScheme(root, config)
    expect(s).toMatchObject({ state: 'missing' })
    const problem = (s as { problem: string }).problem
    expect(problem).toContain('release.ios.scheme "App"')
    expect(problem).toContain(SCHEME)
    expect(problem).toContain('targets: "Other"')
    expect(existsSync(join(root, SCHEME))).toBe(false)
  })

  test('preflight registers when the pbxproj exists; fails when the scheme cannot be made', async () => {
    expect(builtinPreflights(repo({}), config).map((p) => p.skipFlag)).not.toContain('scheme')
    const root = repo({ [PBX]: 'no targets' })
    const p = builtinPreflights(root, config).find((x) => x.skipFlag === 'scheme')!
    expect(p.platforms).toEqual(['ios'])
    expect(() => p.check({ root, config } as never, {} as never)).toThrow('is not a shared scheme')
  })

  test('a scheme file under another name is a stray: the folder, the scheme and the files', () => {
    const DIR = 'app/ios/App.xcodeproj/xcshareddata/xcschemes'
    expect(strayScheme(repo({ [PBX]: pbx }), config)).toBeUndefined()
    expect(strayScheme(repo({ [PBX]: pbx, [SCHEME]: '<Scheme/>' }), config)).toBeUndefined()
    // Other schemes next to the configured one are fine.
    expect(
      strayScheme(repo({ [PBX]: pbx, [SCHEME]: '<Scheme/>', [`${DIR}/Extra.xcscheme`]: '' }), config),
    ).toBeUndefined()
    expect(
      strayScheme(repo({ [PBX]: pbx, [`${DIR}/ios.xcscheme`]: '', [`${DIR}/notes.txt`]: '' }), config),
    ).toEqual({ dir: DIR, scheme: 'App', found: ['ios.xcscheme'] })
  })

  test('doctor: a stray scheme warns and names the file to rename or delete', () => {
    const stray = () => ({ dir: 'p/xcschemes', scheme: 'app', found: ['ios.xcscheme'] })
    const creatable = () => ({ file: 'f', state: 'creatable' as const })
    expect(checkIosScheme(creatable, 'h', stray, true)).toEqual({
      id: 'ios-scheme',
      label: 'iOS scheme',
      status: 'warn',
      detail: 'p/xcschemes has ios.xcscheme but no app.xcscheme',
      hint: 'Rename p/xcschemes/ios.xcscheme to app.xcscheme, or delete it: the Kotlin toolchain builds with `-scheme app` and writes app.xcscheme only when the folder has no scheme',
    })
    // Without release.ios there is no scheme state, and the stray is still reported.
    expect(checkIosScheme(() => undefined, 'h', stray)?.hint).toBe(
      'Rename p/xcschemes/ios.xcscheme to app.xcscheme, or delete it: `xcodebuild -scheme app` fails without it',
    )
    const two = () => ({ dir: 'p', scheme: 'app', found: ['a.xcscheme', 'b.xcscheme'] })
    expect(checkIosScheme(creatable, 'h', two)).toMatchObject({
      detail: 'p has a.xcscheme, b.xcscheme but no app.xcscheme',
    })
    // A scheme that cannot be found or written still fails first.
    expect(checkIosScheme(() => ({ file: 'f', state: 'missing', problem: 'nope' }), 'h', stray)?.status).toBe(
      'fail',
    )
  })

  test('doctor: ok when present or creatable, fail when neither, absent when not applicable', () => {
    expect(checkIosScheme(() => undefined)).toBeUndefined()
    expect(checkIosScheme(() => ({ file: 'f', state: 'present' }))?.status).toBe('ok')
    expect(checkIosScheme(() => ({ file: 'f', state: 'creatable' }))).toMatchObject({
      status: 'ok',
      detail: 'f is not on disk; `kit release ios` writes it',
    })
    expect(checkIosScheme(() => ({ file: 'f', state: 'missing', problem: 'nope' }), 'do x')).toMatchObject({
      id: 'ios-scheme',
      status: 'fail',
      detail: 'nope',
      hint: 'do x',
    })
  })
})
