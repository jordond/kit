// A Kotlin toolchain repo with no root package.json: npm packages install per directory.
export default {
  name: 'Dirs',
  toolchain: { root: '.' },
  targets: {
    app: { kind: 'kotlin', dir: '.' },
    api: { kind: 'worker', dir: 'api' },
    admin: { kind: 'vite', dir: 'admin' },
    site: { kind: 'astro', dir: 'site' },
    shared: { kind: 'custom', dir: 'packages/shared' },
    // No package.json: never part of a deps run.
    docs: { kind: 'custom', dir: 'docs' },
  },
}
