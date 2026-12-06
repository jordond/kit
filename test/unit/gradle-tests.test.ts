import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { configSchema } from '../../src/config/schema'
import { dropUnrunnable, isAppleTest, type Skipped } from '../../src/lib/gradle-tests'
import { targetCommands } from '../../src/lib/targets'

const root = '/repo'
const mac = { platform: 'darwin', arch: 'arm64' }
const linux = { platform: 'linux', arch: 'x64' }

const make = (test?: string | string[]) =>
  configSchema.parse({
    name: 'x',
    gradle: { root: 'apps/client' },
    targets: { client: { kind: 'gradle', dir: 'apps/client', ...(test ? { test } : {}) } },
  })
const INIT = join(import.meta.dir, '../../gradle/init/kit-host-test.init.gradle')
const LIST = [':shared:testAndroidHostTest', ':shared:iosSimulatorArm64Test', ':android:test']

function plan(config: ReturnType<typeof make>, host: typeof mac, extra: object = {}) {
  const skipped: Skipped[] = []
  const cmds = targetCommands(root, config, 'client', 'test', { host, skipped, ...extra })
  return { cmds, skipped }
}

describe('isAppleTest', () => {
  test.each([
    ['iosSimulatorArm64Test', true],
    [':shared:iosX64Test', true],
    ['iosArm64Test', true],
    ['macosArm64Test', true],
    ['macosX64Test', true],
    ['tvosSimulatorArm64Test', true],
    ['watchosArm64Test', true],
    ['iosTest', false],
    ['macosTest', false],
    ['allTests', false],
    ['jvmTest', false],
    [':shared:testAndroidHostTest', false],
  ])('%s', (task, expected) => expect(isAppleTest(task)).toBe(expected))
})

describe('dropUnrunnable', () => {
  test('off macOS the Apple tasks go, with a note', () => {
    const skipped: Skipped[] = []
    expect(dropUnrunnable(LIST, linux, 'client', skipped)).toEqual([LIST[0]!, LIST[2]!])
    expect(skipped).toEqual([
      { target: 'client', tasks: [LIST[1]!], reason: expect.stringContaining('macOS') },
    ])
  })

  test('on macOS everything stays, whatever the architecture', () => {
    for (const arch of ['arm64', 'x64']) {
      expect(dropUnrunnable([...LIST, 'iosX64Test'], { platform: 'darwin', arch }, 'client')).toHaveLength(4)
    }
  })

  test('aggregates are never dropped', () => {
    expect(dropUnrunnable(['iosTest', 'allTests'], linux, 'client')).toEqual(['iosTest', 'allTests'])
  })
})

describe('configured gradle test list', () => {
  test('Linux runs the rest, extra arguments kept', () => {
    const { cmds, skipped } = plan(make(LIST), linux, { extra: ['--rerun-tasks'] })
    expect(cmds![0]!.cmd.slice(1)).toEqual([LIST[0]!, LIST[2]!, '--rerun-tasks'])
    expect(skipped).toHaveLength(1)
  })

  test('macOS runs the whole list', () => {
    expect(plan(make(LIST), mac).cmds![0]!.cmd.slice(1)).toEqual(LIST)
  })

  test('a list of only Apple tasks skips the target', () => {
    const { cmds, skipped } = plan(make(['iosSimulatorArm64Test', 'iosX64Test']), linux)
    expect(cmds).toBeUndefined()
    expect(skipped[0]!.tasks).toEqual(['iosSimulatorArm64Test', 'iosX64Test'])
  })

  test('the default and an explicit -p are untouched', () => {
    expect(plan(make(), linux).cmds![0]!.cmd.slice(1)).toEqual(['--init-script', INIT, 'kitHostTest'])
    const scoped = plan(make(LIST), linux, { platforms: ['iosSimulatorArm64'] })
    expect(scoped.cmds![0]!.cmd.slice(1)).toEqual(['iosSimulatorArm64Test'])
  })
})

describe('kitHostTest default', () => {
  test('-m without -p scopes it to the module, with kit init script', () => {
    const cmd = plan(make(), linux, { modules: ['shared'] }).cmds![0]!.cmd
    expect(cmd.slice(1)).toEqual(['--init-script', INIT, ':shared:kitHostTest'])
  })
  test('a configured test, and -p, run without the init script', () => {
    expect(plan(make(LIST), mac).cmds![0]!.cmd).not.toContain('--init-script')
    const scoped = plan(make(), mac, { modules: ['shared'], platforms: ['android'] })
    expect(scoped.cmds![0]!.cmd.slice(1)).toEqual([':shared:testAndroidHostTest'])
  })
  test('the init script ships and registers kitHostTest over non-Release Test tasks', async () => {
    const text = await Bun.file(INIT).text()
    expect(text).toContain("register('kitHostTest')")
    expect(text).toContain("!it.name.contains('Release')")
    expect(text).toContain('gradle.lifecycle.beforeProject')
  })
})
