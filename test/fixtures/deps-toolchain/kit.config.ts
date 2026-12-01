// A Kotlin toolchain app with no package.json anywhere: `kit deps` has only Kotlin versions to list.
export default {
  name: 'Toolchain',
  toolchain: { root: '.' },
  targets: { app: { kind: 'kotlin', dir: '.' } },
}
