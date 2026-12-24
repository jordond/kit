import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CATALOG_REF,
  catalogRefs,
  depsScope,
  inRangeOutdated,
  manifestPaths,
  narrowDirs,
  nestedCopies,
  nextRange,
  type OpenManifest,
  type PackageManifest,
  planEdits,
  restoreCatalogRefs,
  setCatalogRange,
  setDeclaredRange,
  wranglerTypesScript,
} from '../../src/commands/deps'

// Ported from brewd lib/manifests.test.ts and commands/deps.test.ts.

const REFERENCES = [
  'catalog:testing',
  'npm:@voidzero-dev/vite-plus-core@8.4.2',
  'workspace:^',
  'file:../vite',
  'link:vite',
  '../vite',
  'vitejs/vite',
  'github:vitejs/vite#main',
  'git+ssh://git@example.com/vite.git',
  'https://example.com/vite.tgz',
]

const root = (): PackageManifest => ({
  workspaces: { catalog: { wrangler: '^4.107.0', 'better-auth': '1.6.27' } },
  devDependencies: { wrangler: CATALOG_REF, typescript: '^6.0.3' },
})

describe('catalogRefs', () => {
  test('finds the names pinned to the catalog, by field', () => {
    expect(catalogRefs(root())).toEqual([{ field: 'devDependencies', name: 'wrangler' }])
  })

  test('is empty for a manifest that pins nothing', () => {
    expect(catalogRefs({ dependencies: { hono: '^4.0.0' } })).toEqual([])
  })
})

describe('restoreCatalogRefs', () => {
  test('puts back a pin that an install unpinned', () => {
    const manifest = root()
    const pinned = catalogRefs(manifest)
    ;(manifest.devDependencies as Record<string, string>).wrangler = '^4.123.0'
    expect(restoreCatalogRefs(manifest, pinned)).toEqual(['wrangler'])
    expect(manifest.devDependencies?.wrangler).toBe(CATALOG_REF)
  })

  test('leaves a literal that was never pinned alone', () => {
    const manifest = root()
    expect(restoreCatalogRefs(manifest, catalogRefs(manifest))).toEqual([])
    expect(manifest.devDependencies?.typescript).toBe('^6.0.3')
  })

  test('ignores a pin whose dependency has since been dropped', () => {
    const manifest: PackageManifest = { devDependencies: {} }
    expect(restoreCatalogRefs(manifest, [{ field: 'devDependencies', name: 'wrangler' }])).toEqual([])
    expect(manifest.devDependencies).toEqual({})
  })
})

describe('nextRange', () => {
  test('keeps how the current range was spelled', () => {
    expect(nextRange('^4.107.0', '4.123.0')).toBe('^4.123.0')
    expect(nextRange('~4.107.0', '4.123.0')).toBe('~4.123.0')
    expect(nextRange('1.6.27', '1.6.30')).toBe('1.6.30')
  })

  test('carets anything it cannot read', () => {
    expect(nextRange('>=4.0.0', '4.123.0')).toBe('^4.123.0')
  })
})

describe('setCatalogRange', () => {
  test('rewrites the catalog entry and reports the move', () => {
    const manifest = root()
    expect(setCatalogRange(manifest, 'wrangler', '4.123.0')).toEqual({
      field: 'catalog',
      from: '^4.107.0',
      to: '^4.123.0',
    })
    const ws = manifest.workspaces as { catalog: Record<string, string> }
    expect(ws.catalog.wrangler).toBe('^4.123.0')
  })

  test('keeps an exact pin exact', () => {
    const manifest = root()
    setCatalogRange(manifest, 'better-auth', '1.6.30')
    expect((manifest.workspaces as { catalog: Record<string, string> }).catalog['better-auth']).toBe('1.6.30')
  })

  test('reads a top-level catalog too', () => {
    const manifest: PackageManifest = { workspaces: ['apps/*'], catalog: { zod: '^4.0.0' } }
    expect(setCatalogRange(manifest, 'zod', '4.5.0')?.to).toBe('^4.5.0')
    expect(manifest.catalog?.zod).toBe('^4.5.0')
  })

  test('is undefined for a package the catalog does not carry', () => {
    expect(setCatalogRange(root(), 'astro', '7.2.2')).toBeUndefined()
  })

  test.each(REFERENCES)('leaves an entry that is a reference alone: %s', (spec) => {
    const manifest: PackageManifest = { catalog: { vite: spec } }
    expect(setCatalogRange(manifest, 'vite', '8.9.0')).toBeUndefined()
    expect(manifest).toEqual({ catalog: { vite: spec } })
  })
})

describe('setDeclaredRange', () => {
  test('rewrites every field that declares a literal', () => {
    const manifest: PackageManifest = {
      dependencies: { react: '^19.2.7' },
      peerDependencies: { react: '^19.0.0' },
    }
    expect(setDeclaredRange(manifest, 'react', '19.3.0')).toEqual([
      { field: 'dependencies', from: '^19.2.7', to: '^19.3.0' },
      { field: 'peerDependencies', from: '^19.0.0', to: '^19.3.0' },
    ])
  })

  test('never overwrites a catalog or workspace reference', () => {
    const manifest: PackageManifest = {
      dependencies: { wrangler: CATALOG_REF, '@app/shared': 'workspace:*' },
    }
    expect(setDeclaredRange(manifest, 'wrangler', '4.123.0')).toEqual([])
    expect(setDeclaredRange(manifest, '@app/shared', '1.0.0')).toEqual([])
    expect(manifest.dependencies).toEqual({ wrangler: CATALOG_REF, '@app/shared': 'workspace:*' })
  })

  test.each(REFERENCES)('never overwrites a reference: %s', (spec) => {
    const manifest: PackageManifest = { dependencies: { vite: spec } }
    expect(setDeclaredRange(manifest, 'vite', '8.9.0')).toEqual([])
    expect(manifest).toEqual({ dependencies: { vite: spec } })
  })
})

const workspace = (): OpenManifest[] => [
  {
    path: 'package.json',
    manifest: {
      workspaces: { catalog: { hono: '^4.12.25', zod: '^4.4.3' } },
      devDependencies: { typescript: CATALOG_REF },
    } satisfies PackageManifest,
  },
  { path: 'apps/api/package.json', manifest: { dependencies: { hono: CATALOG_REF, aws4fetch: '1.0.20' } } },
]

describe('planEdits', () => {
  test('reports the catalog entry it moved', () => {
    expect(planEdits(workspace(), 'hono', '4.13.2')).toEqual([
      { path: 'package.json', name: 'hono', change: { field: 'catalog', from: '^4.12.25', to: '^4.13.2' } },
    ])
  })

  test('falls through to the package that declares its own version', () => {
    expect(planEdits(workspace(), 'aws4fetch', '1.0.21')).toEqual([
      {
        path: 'apps/api/package.json',
        name: 'aws4fetch',
        change: { field: 'dependencies', from: '1.0.20', to: '1.0.21' },
      },
    ])
  })

  test('plans nothing for a package the workspace does not declare', () => {
    expect(planEdits(workspace(), 'astro', '7.2.2')).toEqual([])
  })

  test('accumulates two packages that share a manifest', () => {
    const files = workspace()
    planEdits(files, 'hono', '4.13.2')
    planEdits(files, 'zod', '4.5.0')
    expect((files[0]!.manifest.workspaces as { catalog: unknown }).catalog).toEqual({
      hono: '^4.13.2',
      zod: '^4.5.0',
    })
  })
})

const OUTDATED_TABLE = `bun outdated v1.3.14 (0d9b296a)
|-----------------------------------------------------------|
| Package            | Current  | Update   | Latest  | Workspace            |
|-----------------------------------------------------------|
| hono               | 4.12.31  | 4.13.2   | 4.13.2  | catalog (@app/api)   |
|-----------------------------------------------------------|
| typescript (dev)   | 6.0.3    | 6.0.3    | 7.0.2   | catalog (app)        |
|-----------------------------------------------------------|
| wrangler (dev)     | 4.114.0  | 4.123.0  | 4.123.0 | catalog (@app/api)   |
|-----------------------------------------------------------|
| hono               | 4.12.31  | 4.13.2   | 4.13.2  | @app/admin           |
|-----------------------------------------------------------|`

describe('inRangeOutdated', () => {
  test('names only the rows whose range already allows the newer version', () => {
    expect(inRangeOutdated(OUTDATED_TABLE)).toEqual(['hono', 'wrangler'])
  })

  test('finds nothing in a table of out-of-range-only rows', () => {
    const table = OUTDATED_TABLE.split('\n')
      .filter((row) => !row.includes('hono') && !row.includes('wrangler'))
      .join('\n')
    expect(inRangeOutdated(table)).toEqual([])
  })
})

// bun 1.4 rules off every row with a full row of dashes, one cell per column.
const OUTDATED_TABLE_1_4 = `bun outdated v1.4.5 (a7733435c)
|---------------------------------------------------------------|
| Package          | Current | Update | Latest | Workspace      |
|------------------|---------|--------|--------|----------------|
| @astrojs/sitemap | 3.7.6   | 3.7.7  | 3.7.7  | pocketvcr-site |
|------------------|---------|--------|--------|----------------|
| astro            | 7.4.13  | 7.4.14 | 7.4.14 | pocketvcr-site |
|------------------|---------|--------|--------|----------------|
| typescript (dev) | 6.0.3   | 6.0.3  | 7.0.2  | pocketvcr-site |
|---------------------------------------------------------------|`

describe('inRangeOutdated: bun 1.4 tables', () => {
  test('a rule between rows is not a package', () => {
    expect(inRangeOutdated(OUTDATED_TABLE_1_4)).toEqual(['@astrojs/sitemap', 'astro'])
  })
})

describe('manifestPaths', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kit-deps-'))
    for (const d of ['apps/api', 'apps/web', 'packages/shared', 'tools/x']) {
      mkdirSync(join(dir, d), { recursive: true })
      writeFileSync(join(dir, d, 'package.json'), '{}')
    }
    mkdirSync(join(dir, 'apps/empty'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  test('root plus every workspace member that has a manifest', () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ workspaces: ['apps/*', 'packages/*'] }))
    expect(manifestPaths(dir).map((p) => p.slice(dir.length + 1))).toEqual([
      'package.json',
      'apps/api/package.json',
      'apps/web/package.json',
      'packages/shared/package.json',
    ])
  })

  test('reads workspaces.packages', () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ workspaces: { packages: ['tools/*'] } }))
    expect(manifestPaths(dir).map((p) => p.slice(dir.length + 1))).toEqual([
      'package.json',
      'tools/x/package.json',
    ])
  })
})

describe('depsScope', () => {
  const targets = {
    app: { kind: 'kotlin', dir: '.' },
    api: { kind: 'worker', dir: 'api' },
    admin: { kind: 'vite', dir: 'apps/admin' },
    web: { kind: 'astro', dir: 'apps/web' },
    docs: { kind: 'custom', dir: 'docs' },
  } as const
  const scope = (files: string[]) => depsScope('/repo', { targets }, (p) => files.includes(p))

  test('a root package.json is the one place to run, whatever the targets hold', () => {
    expect(scope(['package.json', 'api/package.json', '.kit/package.json'])).toEqual({
      perDir: false,
      dirs: [{ dir: '.', names: [] }],
    })
  })

  test('without one: each target directory with a package.json, then the kit install dir', () => {
    expect(scope(['api/package.json', 'apps/admin/package.json', '.kit/package.json'])).toEqual({
      perDir: true,
      dirs: [
        { dir: 'api', names: ['api'] },
        { dir: 'apps/admin', names: ['admin'] },
        { dir: '.kit', names: ['kit'] },
      ],
    })
  })

  test('targets under one lockfile share its directory', () => {
    const files = ['apps/package.json', 'apps/bun.lock', 'apps/admin/package.json', 'apps/web/package.json']
    expect(scope(files).dirs).toEqual([{ dir: 'apps', names: ['admin', 'web'] }])
  })

  test('a lockfile with no manifest beside it is not an install directory', () => {
    expect(scope(['bun.lock', 'api/package.json']).dirs).toEqual([{ dir: 'api', names: ['api'] }])
  })

  test('nothing to run in a repo with no package.json at all', () => {
    expect(scope([])).toEqual({ perDir: true, dirs: [] })
  })
})

describe('narrowDirs', () => {
  const perDir = {
    perDir: true,
    dirs: [
      { dir: 'api', names: ['api'] },
      { dir: 'packages/shared', names: ['shared'] },
      { dir: '.kit', names: ['kit'] },
    ],
  }

  test('target names and directories pick; every other word is a package', () => {
    expect(narrowDirs(perDir, ['wrangler', 'shared', 'api'])).toEqual({
      dirs: [perDir.dirs[0]!, perDir.dirs[1]!],
      rest: ['wrangler'],
      narrowed: true,
    })
    expect(narrowDirs(perDir, ['.kit']).dirs).toEqual([perDir.dirs[2]!])
  })

  test('no name: every directory', () => {
    expect(narrowDirs(perDir, ['zod'])).toEqual({ dirs: perDir.dirs, rest: ['zod'], narrowed: false })
  })

  test('a workspace root reads no target names', () => {
    const rootOnly = { perDir: false, dirs: [{ dir: '.', names: [] }] }
    expect(narrowDirs(rootOnly, ['api', 'zod'])).toEqual({
      dirs: rootOnly.dirs,
      rest: ['api', 'zod'],
      narrowed: false,
    })
  })
})

describe('wranglerTypesScript', () => {
  test('finds the script that writes the types by what it runs, not by its name', () => {
    expect(
      wranglerTypesScript({ dev: 'wrangler dev', 'gen:env': 'wrangler types --strict-vars false' }),
    ).toBe('gen:env')
  })

  test('a script that only checks the file is not it', () => {
    expect(wranglerTypesScript({ typecheck: 'wrangler types --check && tsc --noEmit' })).toBeUndefined()
    expect(wranglerTypesScript(undefined)).toBeUndefined()
  })
})

const LOCK = `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "site", "dependencies": { "astro": "^7.4.14", "vite": "^8.0.0" } } },
  "packages": {
    "@types/node": ["@types/node@24.1.0", "", {}, "sha512-a"],

    "astro": ["astro@7.4.14", "", { "dependencies": { "vite": "^7.0.0" } }, "sha512-b"],

    "node": ["node@1.0.0", "", {}, "sha512-c"],

    "vite": ["vite@8.0.1", "", {}, "sha512-d"],

    "astro/vite": ["vite@7.3.0", "", {}, "sha512-e"],

    "@astrojs/check/@types/node": ["@types/node@22.9.0", "", {}, "sha512-f"],

    "astro/vite/esbuild": ["esbuild@0.27.0", "", {}, "sha512-g"],
  }
}
`

describe('nestedCopies', () => {
  test('finds a dependent that kept its own copy of a package on another version', () => {
    expect(nestedCopies(LOCK, ['vite', 'astro'])).toEqual([
      { name: 'vite', version: '8.0.1', nested: [{ parent: 'astro', version: '7.3.0' }] },
    ])
  })

  test('reads scoped names as one segment: @types/node is not node', () => {
    expect(nestedCopies(LOCK, ['node'])).toEqual([])
    expect(nestedCopies(LOCK, ['@types/node'])).toEqual([
      { name: '@types/node', version: '24.1.0', nested: [{ parent: '@astrojs/check', version: '22.9.0' }] },
    ])
  })

  test('a nested copy on the same version, or a package with none, is not reported', () => {
    expect(nestedCopies(LOCK.replace('vite@7.3.0', 'vite@8.0.1'), ['vite'])).toEqual([])
    expect(nestedCopies(LOCK, ['esbuild'])).toEqual([])
    expect(nestedCopies('', ['vite'])).toEqual([])
  })
})
