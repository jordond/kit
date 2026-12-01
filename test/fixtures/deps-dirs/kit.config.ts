// A repo with no root package.json: npm packages install per directory (as a Kotlin toolchain app's do).
export default {
  name: 'Dirs',
  targets: {
    api: { kind: 'worker', dir: 'api' },
    admin: { kind: 'vite', dir: 'admin' },
    site: { kind: 'astro', dir: 'site' },
    shared: { kind: 'custom', dir: 'packages/shared' },
    // No package.json: never part of a deps run.
    docs: { kind: 'custom', dir: 'docs' },
  },
}
