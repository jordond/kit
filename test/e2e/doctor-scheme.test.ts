import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Fixture, fixture } from '../helpers/fixture'

/**
 * A Kotlin toolchain app builds iOS with `xcodebuild -scheme app` and writes app.xcscheme only into
 * a schemes folder that has none. A renamed copy left there blocks every build.
 */

const PROJECT = 'iosApp/iosApp.xcodeproj'
const SCHEMES = `${PROJECT}/xcshareddata/xcschemes`

let fx: Fixture
beforeEach(() => {
  // app-toolchain configures app.ios with project iosApp/iosApp.xcodeproj and scheme iosApp.
  fx = fixture('app-toolchain', ['xcodebuild', 'xcrun'])
  mkdirSync(join(fx.dir, SCHEMES), { recursive: true })
  writeFileSync(join(fx.dir, PROJECT, 'project.pbxproj'), '// !$*UTF8*$!\n{}\n')
})
afterEach(() => fx.cleanup())

const scheme = async () => {
  const r = await fx.kit(['doctor', '--json'])
  const checks = JSON.parse(r.stdout).checks as {
    id: string
    status: string
    detail?: string
    hint?: string
  }[]
  return checks.find((c) => c.id === 'ios-scheme')
}

test('doctor warns about a scheme file that is not the configured scheme, by name', async () => {
  writeFileSync(join(fx.dir, SCHEMES, 'ios.xcscheme'), '<Scheme/>\n')
  const check = await scheme()
  expect(check).toMatchObject({
    status: 'warn',
    detail: `${SCHEMES} has ios.xcscheme but no iosApp.xcscheme`,
  })
  expect(check!.hint).toContain(`Rename ${SCHEMES}/ios.xcscheme to iosApp.xcscheme, or delete it`)
  expect(check!.hint).toContain('-scheme iosApp')

  const plain = await fx.kit(['doctor'])
  expect(plain.stderr).toContain('▲ iOS scheme')
})

test('no warning once the file is renamed, or when the folder has no scheme at all', async () => {
  expect((await scheme())?.status).not.toBe('warn')
  writeFileSync(join(fx.dir, SCHEMES, 'ios.xcscheme'), '<Scheme/>\n')
  renameSync(join(fx.dir, SCHEMES, 'ios.xcscheme'), join(fx.dir, SCHEMES, 'iosApp.xcscheme'))
  expect((await scheme())?.status).not.toBe('warn')
})
