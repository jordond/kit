import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hostAbi } from '../../src/lib/devices'
import { type Fixture, fixture } from '../helpers/fixture'

let f: Fixture
let avdHome: string

/** Fakes log plain `bin argv...` lines here; the fixture's own JSON log is only for the default fakes. */
const argv = (): string[] => {
  try {
    return readFileSync(join(f.dir, '.argv.log'), 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

/** A fake that records `<bin> <args>` and runs `body` (sh) with `$*` as the argument string. */
const fake = (bin: string, body: string): void =>
  f.script(bin, `echo "${bin} $*" >> "${join(f.dir, '.argv.log')}"\nUP="${join(f.dir, '.up')}"\n${body}`)

const adbFake = `
case "$*" in
  "devices -l")
    echo "List of devices attached"
    [ -f "$UP" ] && echo "emulator-5554          device product:sdk_gphone64 model:sdk_gphone64_arm64 device:emu64a"
    exit 0;;
  "-s emulator-5554 emu avd name") cat "$UP.avd" 2>/dev/null || echo Pixel_Test; echo OK; exit 0;;
  "-s emulator-5554 emu kill") rm -f "$UP"; exit 0;;
  *getprop*) echo 1; exit 0;;
esac
exit 0`

const emulatorFake = `
case "$1" in
  -list-avds) echo Pixel_Test; echo Spare_AVD;;
  -avd) touch "$UP"; echo "$2" > "$UP.avd";;
esac
exit 0`

const avdmanagerFake = `
case "$*" in
  "list device -c") printf 'pixel_9\\npixel_10_pro_xl\\nwear_round\\n';;
esac
exit 0`

const run = (args: string[], env: Record<string, string> = {}) =>
  f.kit(args, { env: { ANDROID_AVD_HOME: avdHome, KIT_DEVICE_TIMEOUT_MS: '20000', ...env } })

beforeEach(() => {
  f = fixture('devices', [])
  avdHome = mkdtempSync(join(tmpdir(), 'kit-avd-'))
  mkdirSync(join(avdHome, 'Pixel_Test.avd'))
  writeFileSync(join(avdHome, 'Pixel_Test.avd', 'config.ini'), 'hw.device.name=pixel_10_pro_xl\n')
  fake('adb', adbFake)
  fake('emulator', emulatorFake)
  fake('avdmanager', avdmanagerFake)
})

afterEach(() => {
  f.cleanup()
  rmSync(avdHome, { recursive: true, force: true })
})

describe('kit device list (android)', () => {
  test('--json lists the running emulator and the shutdown AVD', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    const r = await run(['device', 'list', 'android', '--json'])
    expect(r.code).toBe(0)
    const { devices } = JSON.parse(r.stdout)
    expect(devices).toEqual([
      {
        id: 'emulator-5554',
        name: 'Pixel_Test',
        platform: 'android',
        kind: 'emulator',
        state: 'booted',
        target: 'android',
      },
      {
        id: 'Spare_AVD',
        name: 'Spare_AVD',
        platform: 'android',
        kind: 'emulator',
        state: 'shutdown',
        target: 'android',
      },
    ])
  })

  test('--booted drops the shutdown AVD', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    const r = await run(['device', 'list', 'android', '--booted', '--json'])
    expect(JSON.parse(r.stdout).devices.map((d: { id: string }) => d.id)).toEqual(['emulator-5554'])
  })

  test('human output goes to stderr, booted first', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    const r = await run(['device', 'list', 'android'])
    expect(r.stdout).toBe('')
    expect(r.stderr.indexOf('● booted')).toBeGreaterThanOrEqual(0)
    expect(r.stderr.indexOf('● booted')).toBeLessThan(r.stderr.indexOf('○ shutdown'))
  })

  test('an unknown platform is a usage error', async () => {
    expect((await run(['device', 'list', 'watch'])).code).toBe(2)
  })
})

describe('kit device boot (android)', () => {
  test('boots an existing AVD with --yes and reports the serial', async () => {
    const r = await run(['device', 'boot', 'android', '--device', 'Pixel_Test', '--yes', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ target: 'android', id: 'emulator-5554', booted: true })
    expect(argv().some((l) => l.startsWith('emulator -avd Pixel_Test'))).toBe(true)
  })

  test('without --device it boots the AVD built from the newest Pixel', async () => {
    const r = await run(['device', 'boot', 'android', '--yes', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).id).toBe('emulator-5554')
    expect(argv().some((l) => l.startsWith('emulator -avd Pixel_Test'))).toBe(true)
  })

  test('reports a running device instead of booting another', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    const r = await run(['device', 'boot', 'android', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ target: 'android', id: 'emulator-5554', booted: true })
    expect(argv().some((l) => l.startsWith('emulator -avd'))).toBe(false)
  })

  test('--dry-run boots nothing', async () => {
    const r = await run(['device', 'boot', 'android', '--yes', '--dry-run', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ target: 'android', id: 'Pixel_Test', booted: false })
    expect(argv().some((l) => l.startsWith('emulator -avd'))).toBe(false)
  })

  test('without --yes in CI it refuses to confirm (exit 2)', async () => {
    const r = await run(['device', 'boot', 'android'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('--yes')
    expect(argv().some((l) => l.startsWith('emulator -avd'))).toBe(false)
  })

  describe('a name that does not exist', () => {
    let sdk: string
    beforeEach(() => {
      sdk = mkdtempSync(join(tmpdir(), 'kit-sdk-'))
      const dir = join(sdk, 'system-images', 'android-36', 'google_apis_playstore', hostAbi())
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'system.img'), '')
    })
    afterEach(() => rmSync(sdk, { recursive: true, force: true }))
    const named = ['device', 'boot', 'android', '--device', 'pvcr-pixel', '--yes', '--json']
    const created = (): string | undefined => argv().find((l) => l.startsWith('avdmanager create avd'))

    test('is created on the Play image under that name, then booted', async () => {
      mkdirSync(join(avdHome, 'pvcr-pixel.avd'))
      const r = await run(named, { ANDROID_HOME: sdk })
      expect(r.code).toBe(0)
      expect(JSON.parse(r.stdout)).toEqual({ target: 'android', id: 'emulator-5554', booted: true })
      expect(created()).toMatch(
        /^avdmanager create avd -n pvcr-pixel -k system-images;android-36;google_apis_playstore;\S+ -d pixel_10_pro_xl$/,
      )
      expect(argv().some((l) => l.startsWith('emulator -avd pvcr-pixel'))).toBe(true)
    })

    test('--dry-run creates and boots nothing', async () => {
      const r = await run([...named, '--dry-run'], { ANDROID_HOME: sdk })
      expect(r.code).toBe(0)
      expect(JSON.parse(r.stdout)).toEqual({ target: 'android', id: 'pvcr-pixel', booted: false })
      expect(created()).toBeUndefined()
    })

    test('without --yes in CI it refuses to confirm (exit 2)', async () => {
      const r = await run(['device', 'boot', 'android', '--device', 'pvcr-pixel'], { ANDROID_HOME: sdk })
      expect(r.code).toBe(2)
      expect(created()).toBeUndefined()
    })

    test('with no system image installed it points at sdkmanager (exit 4)', async () => {
      rmSync(join(sdk, 'system-images'), { recursive: true })
      const r = await run(named, { ANDROID_HOME: sdk })
      expect(r.code).toBe(4)
      expect(r.stderr).toContain('sdkmanager')
    })
  })
})

describe('kit device shutdown (android)', () => {
  test('kills the lone running emulator and waits for its serial to go', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    const r = await run(['device', 'shutdown', 'android', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({
      id: 'emulator-5554',
      name: 'Pixel_Test',
      platform: 'android',
      wasRunning: true,
    })
    expect(argv()).toContain('adb -s emulator-5554 emu kill')
  })

  test('--dry-run kills nothing', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    const r = await run(['device', 'shutdown', 'android', '--dry-run', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).wasRunning).toBe(true)
    expect(argv().some((l) => l.includes('emu kill'))).toBe(false)
  })

  test('with nothing running it exits 0 with a note', async () => {
    const r = await run(['device', 'shutdown', 'android'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('No android simulator or emulator is running')
    expect(argv().some((l) => l.includes('emu kill'))).toBe(false)
  })

  test('with nothing running --json says so', async () => {
    const r = await run(['device', 'shutdown', 'android', '--json'])
    expect(JSON.parse(r.stdout)).toEqual({ id: null, name: null, platform: 'android', wasRunning: false })
  })

  test('--device names an AVD that is not running: wasRunning false, nothing killed', async () => {
    const r = await run(['device', 'shutdown', 'android', '--device', 'Spare_AVD', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).wasRunning).toBe(false)
    expect(argv().some((l) => l.includes('emu kill'))).toBe(false)
  })

  test('an unknown --device is a usage error', async () => {
    expect((await run(['device', 'shutdown', 'android', '--device', 'Nope'])).code).toBe(2)
  })

  test('several running emulators are listed, not guessed', async () => {
    f.script(
      'adb',
      `echo "adb $*" >> "${join(f.dir, '.argv.log')}"
case "$*" in
  "devices -l") echo "List of devices attached"; echo "emulator-5554 device model:a"; echo "emulator-5556 device model:b";;
  "-s emulator-5554 emu avd name") echo One; echo OK;;
  "-s emulator-5556 emu avd name") echo Two; echo OK;;
esac
exit 0`,
    )
    const r = await run(['device', 'shutdown', 'android'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('One (emulator-5554)')
    expect(r.stderr).toContain('Two (emulator-5556)')
    expect(argv().some((l) => l.includes('emu kill'))).toBe(false)
  })

  test('a physical device is refused', async () => {
    f.script(
      'adb',
      `echo "adb $*" >> "${join(f.dir, '.argv.log')}"
case "$*" in
  "devices -l") echo "List of devices attached"; echo "R58M123ABC device model:Pixel_8";;
esac
exit 0`,
    )
    const r = await run(['device', 'shutdown', 'android', '--device', 'R58M123ABC'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('physical device')
    expect(argv().some((l) => l.includes('emu kill'))).toBe(false)
  })
})

describe('emulator args (android)', () => {
  const HEADLESS = '-no-window -no-audio -no-boot-anim'
  const boot = ['device', 'boot', 'android', '--device', 'Pixel_Test', '--yes']
  const emulatorLine = (): string | undefined => argv().find((l) => l.startsWith('emulator -avd'))
  const configure = (args: string[]): void =>
    writeFileSync(
      join(f.dir, 'kit.config.ts'),
      `export default { name: 'Devices', gradle: { root: '.' }, devices: { android: { emulatorArgs: ${JSON.stringify(args)} } } }\n`,
    )

  test('with none configured the emulator gets only the AVD', async () => {
    const r = await run(boot, { CI: '' })
    expect(r.code).toBe(0)
    expect(emulatorLine()).toBe('emulator -avd Pixel_Test')
    expect(r.stderr).not.toContain('emulator args')
  })

  test('in CI the headless flags follow the AVD', async () => {
    expect((await run(boot)).code).toBe(0)
    expect(emulatorLine()).toBe(`emulator -avd Pixel_Test ${HEADLESS}`)
  })

  test('config args are passed and printed', async () => {
    configure(['-feature', '-HardwareDecoder'])
    const r = await run(boot, { CI: '' })
    expect(r.code).toBe(0)
    expect(emulatorLine()).toBe('emulator -avd Pixel_Test -feature -HardwareDecoder')
    expect(r.stderr).toContain('  emulator args: -feature -HardwareDecoder')
  })

  test('KIT_EMULATOR_ARGS is split and passed', async () => {
    const r = await run(boot, { CI: '', KIT_EMULATOR_ARGS: '  -packet-streamer-endpoint   default ' })
    expect(r.code).toBe(0)
    expect(emulatorLine()).toBe('emulator -avd Pixel_Test -packet-streamer-endpoint default')
    expect(r.stderr).toContain('  emulator args: -packet-streamer-endpoint default')
  })

  test('order: the AVD, the CI headless flags, config args, then KIT_EMULATOR_ARGS', async () => {
    configure(['-feature', '-HardwareDecoder'])
    const r = await run(boot, { KIT_EMULATOR_ARGS: '-packet-streamer-endpoint default' })
    expect(r.code).toBe(0)
    expect(emulatorLine()).toBe(
      `emulator -avd Pixel_Test ${HEADLESS} -feature -HardwareDecoder -packet-streamer-endpoint default`,
    )
  })

  test('--dry-run prints the args and boots nothing', async () => {
    configure(['-feature', '-HardwareDecoder'])
    const r = await run([...boot, '--dry-run'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('  emulator args: -feature -HardwareDecoder')
    expect(emulatorLine()).toBeUndefined()
  })

  test('-avd in the config is a usage error: kit picks the AVD', async () => {
    configure(['-avd', 'Other'])
    const r = await run(boot)
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('devices.android.emulatorArgs cannot hold -avd')
    expect(emulatorLine()).toBeUndefined()
  })

  test('@name in KIT_EMULATOR_ARGS is a usage error', async () => {
    const r = await run(boot, { KIT_EMULATOR_ARGS: '@Other -no-snapshot' })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('KIT_EMULATOR_ARGS cannot hold @Other')
    expect(emulatorLine()).toBeUndefined()
  })

  test('an emulator already running is used as is, with one note that the args were not applied', async () => {
    configure(['-feature', '-HardwareDecoder'])
    writeFileSync(join(f.dir, '.up'), '')
    const note = 'emulator args not applied (the emulator was already running): -feature -HardwareDecoder -x'
    for (const args of [
      boot,
      ['device', 'boot', 'android'],
      ['device', 'statusbar', 'android', '--dry-run'],
    ]) {
      const r = await run(args, { KIT_EMULATOR_ARGS: '-x' })
      expect(r.code).toBe(0)
      expect(r.stderr.split(note).length).toBe(2)
    }
    expect(emulatorLine()).toBeUndefined()
  })

  test('an emulator already running prints no note when no args are configured', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    const r = await run(boot)
    expect(r.code).toBe(0)
    expect(r.stderr).not.toContain('emulator args')
  })

  const logFile = join(tmpdir(), 'kit-emulator-Pixel_Test.log')
  const hint =
    'If the emulator needs other arguments to boot, set `devices.android.emulatorArgs` in kit.config.ts or `KIT_EMULATOR_ARGS`'

  test('a boot that never reaches adb times out with the emulator log tail, its path and the hint', async () => {
    fake(
      'emulator',
      `
case "$1" in
  -list-avds) echo Pixel_Test;;
  -avd) for n in 1 2 3 4 5 6 7; do echo "netsim line $n"; done; exec sleep 4;;
esac
exit 0`,
    )
    const r = await run(boot, { KIT_DEVICE_TIMEOUT_MS: '1500' })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('Gave up waiting for Pixel_Test to appear in adb devices')
    expect(r.stderr).toContain(
      ['netsim line 3', 'netsim line 4', 'netsim line 5', 'netsim line 6', 'netsim line 7'].join('\n'),
    )
    expect(r.stderr).not.toContain('netsim line 2')
    expect(r.stderr).toContain(`See ${logFile}`)
    expect(r.stderr).toContain(hint)
  })

  test('a boot that never completes times out the same way', async () => {
    fake(
      'emulator',
      `
case "$1" in
  -list-avds) echo Pixel_Test;;
  -avd) touch "$UP"; echo "stuck on boot animation"; exec sleep 4;;
esac
exit 0`,
    )
    fake('adb', adbFake.replace('*getprop*) echo 1;', '*getprop*) echo 0;'))
    const r = await run(boot, { KIT_DEVICE_TIMEOUT_MS: '1500' })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('Gave up waiting for Pixel_Test to finish booting')
    expect(r.stderr).toContain('stuck on boot animation')
    // The log is this boot's alone: nothing of an earlier, longer one is left under it.
    expect(r.stderr).not.toContain('netsim line')
    expect(r.stderr).toContain(`See ${logFile}`)
    expect(r.stderr).toContain(hint)
  })
})

describe('kit device statusbar (android)', () => {
  test('pins the status bar through demo mode', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    const r = await run(['device', 'statusbar', 'android'])
    expect(r.code).toBe(0)
    const lines = argv().filter((l) => l.startsWith('adb -s emulator-5554 shell'))
    expect(lines[0]).toBe('adb -s emulator-5554 shell cmd safety_center clear-data')
    expect(lines).toContain('adb -s emulator-5554 shell settings put global sysui_demo_allowed 1')
    expect(lines).toContain(
      'adb -s emulator-5554 shell am broadcast -a com.android.systemui.demo -e command clock -e hhmm 0941',
    )
  })

  test('--clear leaves demo mode', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    const r = await run(['device', 'statusbar', 'android', '--clear'])
    expect(r.code).toBe(0)
    expect(argv()).toContain(
      'adb -s emulator-5554 shell am broadcast -a com.android.systemui.demo -e command exit',
    )
    expect(argv().some((l) => l.includes('sysui_demo_allowed'))).toBe(false)
  })

  test('--dry-run prints the plan and runs nothing', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    const r = await run(['device', 'statusbar', 'android', '--dry-run', '--json'])
    const out = JSON.parse(r.stdout)
    expect(out.applied).toBe(false)
    expect(out.plan.length).toBe(8)
    expect(argv().some((l) => l.includes('am broadcast'))).toBe(false)
  })

  test('--device <AVD name> boots it and drives its serial', async () => {
    const r = await run(['device', 'statusbar', 'android', '--device', 'Pixel_Test', '--yes'])
    expect(r.code).toBe(0)
    expect(argv().some((l) => l.startsWith('emulator -avd Pixel_Test'))).toBe(true)
    expect(argv().some((l) => l.startsWith('adb -s emulator-5554 shell'))).toBe(true)
  })

  test('--device <AVD name> under --dry-run asks once and drives no adb serial named after the AVD', async () => {
    const r = await run(['device', 'statusbar', 'android', '--device', 'Pixel_Test', '--yes', '--dry-run'])
    expect(r.code).toBe(0)
    expect(r.stderr + r.stdout).not.toContain('-s Pixel_Test')
    expect(argv().some((l) => l.startsWith('emulator -avd'))).toBe(false)
  })

  test('--device <adb serial> is used as given without booting', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    expect((await run(['device', 'statusbar', 'android', '--device', 'emulator-5554'])).code).toBe(0)
    expect(argv().some((l) => l.startsWith('emulator -avd'))).toBe(false)
  })

  test('with no device running it fails with exit 4 and points at boot', async () => {
    const r = await run(['device', 'statusbar', 'android'])
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('kit device boot android')
    expect(argv().some((l) => l.startsWith('emulator -avd'))).toBe(false)
  })
})

const SIMS = (booted: boolean) =>
  JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-26-1': [
        {
          udid: 'UDID-PHONE',
          name: 'iPhone 17 Pro',
          state: booted ? 'Booted' : 'Shutdown',
          isAvailable: true,
          deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro',
        },
        {
          udid: 'UDID-PAD',
          name: 'iPad Pro 13-inch (M5)',
          state: 'Shutdown',
          isAvailable: true,
          deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5',
        },
      ],
    },
  })

describe.if(process.platform === 'darwin')('kit device (ios)', () => {
  beforeEach(() => {
    writeFileSync(join(f.dir, '.sims-off.json'), SIMS(false))
    writeFileSync(join(f.dir, '.sims-on.json'), SIMS(true))
    writeFileSync(
      join(f.dir, '.runtimes.json'),
      JSON.stringify({
        runtimes: [
          {
            identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-1',
            version: '26.1',
            platform: 'iOS',
            isAvailable: true,
          },
        ],
      }),
    )
    const type = (name: string, productFamily: string) => ({
      identifier: `com.apple.CoreSimulator.SimDeviceType.${name.replaceAll(' ', '-')}`,
      name,
      productFamily,
    })
    writeFileSync(
      join(f.dir, '.types.json'),
      JSON.stringify({
        devicetypes: [
          type('iPhone 17 Pro', 'iPhone'),
          type('iPhone 17 Pro Max', 'iPhone'),
          type('iPad Pro 13-inch (M5)', 'iPad'),
        ],
      }),
    )
    fake(
      'xcrun',
      `
case "$*" in
  "simctl list devices -j") if [ -f "$UP" ]; then cat "${join(f.dir, '.sims-on.json')}"; else cat "${join(f.dir, '.sims-off.json')}"; fi;;
  "simctl boot "*) touch "$UP";;
  "simctl shutdown "*) rm -f "$UP";;
  "simctl list runtimes -j") cat "${join(f.dir, '.runtimes.json')}";;
  "simctl list devicetypes -j") cat "${join(f.dir, '.types.json')}";;
  "simctl create "*) echo UDID-NEW;;
esac
exit 0`,
    )
    fake('open', 'exit 0')
  })

  test('list ios --json shows the iPhone simulator, not the iPad', async () => {
    const r = await run(['device', 'list', 'ios', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout).devices).toEqual([
      {
        id: 'UDID-PHONE',
        name: 'iPhone 17 Pro',
        platform: 'ios',
        kind: 'simulator',
        state: 'shutdown',
        os: '26.1',
        target: 'ios',
      },
    ])
  })

  test('boot ios --device boots that simulator', async () => {
    const r = await run(['device', 'boot', 'ios', '--device', 'iPhone 17 Pro', '--yes', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ target: 'ios', id: 'UDID-PHONE', booted: true })
    expect(argv()).toContain('xcrun simctl boot UDID-PHONE')
    expect(argv()).toContain('xcrun simctl bootstatus UDID-PHONE -b')
  })

  test('statusbar ios --device <simulator name> boots it and pins its UDID', async () => {
    expect((await run(['device', 'statusbar', 'ios', '--device', 'iPhone 17 Pro', '--yes'])).code).toBe(0)
    expect(argv()).toContain('xcrun simctl boot UDID-PHONE')
    expect(argv().some((l) => l.startsWith('xcrun simctl status_bar UDID-PHONE override'))).toBe(true)
  })

  test('--device <name in devices.ios.simulators> that is missing plans a create of its type', async () => {
    writeFileSync(
      join(f.dir, 'kit.config.ts'),
      `export default { name: 'Devices', gradle: { root: '.' }, devices: { ios: { simulators: { 'pvcr-iphone': 'iPhone 17 Pro Max' } } } }\n`,
    )
    writeFileSync(
      join(f.dir, '.runtimes.json'),
      JSON.stringify({
        runtimes: [
          {
            identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-1',
            version: '26.1',
            platform: 'iOS',
            isAvailable: true,
            supportedDeviceTypes: [{ identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro-Max' }],
          },
        ],
      }),
    )
    const r = await run(['device', 'statusbar', 'ios', '--device', 'pvcr-iphone', '--yes', '--dry-run'])
    expect(r.stderr + r.stdout).toContain('Create "pvcr-iphone" as iPhone 17 Pro Max')
    expect(r.stderr).not.toContain('physical')
    expect(argv().some((l) => l.includes('simctl create'))).toBe(false)
  })

  test('statusbar ios --device <UDID> is used as given without booting', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    expect((await run(['device', 'statusbar', 'ios', '--device', 'UDID-PHONE'])).code).toBe(0)
    expect(argv().some((l) => l.startsWith('xcrun simctl boot'))).toBe(false)
    expect(argv().some((l) => l.startsWith('xcrun simctl status_bar UDID-PHONE override'))).toBe(true)
  })

  test('statusbar ios pins and clears on the booted simulator', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    expect((await run(['device', 'statusbar', 'ios'])).code).toBe(0)
    expect(argv()).toContain(
      'xcrun simctl status_bar UDID-PHONE override --time 9:41 --batteryState charged --batteryLevel 100 --cellularBars 4 --wifiBars 3',
    )
    expect((await run(['device', 'statusbar', 'ios', '--clear'])).code).toBe(0)
    expect(argv()).toContain('xcrun simctl status_bar UDID-PHONE clear')
  })

  test('statusbar ios with nothing booted fails with exit 4', async () => {
    const r = await run(['device', 'statusbar', 'ios'])
    expect(r.code).toBe(4)
    expect(r.stderr).toContain('kit device boot ios')
  })

  test('statusbar ipad finds no iPad running', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    expect((await run(['device', 'statusbar', 'ipad'])).code).toBe(4)
  })

  test('boot --json prints only the JSON document on stdout', async () => {
    const r = await run(['device', 'boot', 'ios', '--device', 'iPhone 17 Pro', '--yes', '--json'])
    expect(r.stdout.trimStart().startsWith('{')).toBe(true)
    expect(JSON.parse(r.stdout)).toEqual({ target: 'ios', id: 'UDID-PHONE', booted: true })
  })

  test('boot --json that creates a simulator still prints only JSON', async () => {
    const r = await run(['device', 'boot', 'ios', '--device', 'pvcr-iphone', '--yes', '--json'])
    expect(JSON.parse(r.stdout)).toEqual({ target: 'ios', id: 'UDID-NEW', booted: true })
  })

  test('list --json prints only the JSON document on stdout', async () => {
    const r = await run(['device', 'list', '--json'])
    expect(r.stdout.trimStart().startsWith('{')).toBe(true)
    expect(Object.keys(JSON.parse(r.stdout))).toEqual(['devices'])
  })

  test('boot ios --device with an unknown name creates it from the newest, largest iPhone', async () => {
    const r = await run(['device', 'boot', 'ios', '--device', 'pvcr-iphone', '--yes', '--json'])
    expect(r.code).toBe(0)
    expect(argv()).toContain(
      'xcrun simctl create pvcr-iphone com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro-Max com.apple.CoreSimulator.SimRuntime.iOS-26-1',
    )
    expect(argv()).toContain('xcrun simctl boot UDID-NEW')
  })

  test('boot ipad --device with an unknown name creates an iPad', async () => {
    const r = await run(['device', 'boot', 'ipad', '--device', 'pvcr-ipad', '--yes'])
    expect(r.code).toBe(0)
    expect(argv().find((l) => l.startsWith('xcrun simctl create pvcr-ipad'))).toContain(
      'SimDeviceType.iPad-Pro-13',
    )
  })

  test('a new name with --dry-run creates and boots nothing', async () => {
    const r = await run(['device', 'boot', 'ios', '--device', 'pvcr-iphone', '--yes', '--dry-run', '--json'])
    expect(JSON.parse(r.stdout)).toEqual({ target: 'ios', id: 'pvcr-iphone', booted: false })
    expect(argv().some((l) => l.includes('simctl create') || l.includes('simctl boot'))).toBe(false)
  })

  test('a new name without --yes in CI refuses to confirm (exit 2)', async () => {
    const r = await run(['device', 'boot', 'ios', '--device', 'pvcr-iphone'])
    expect(r.code).toBe(2)
    expect(argv().some((l) => l.includes('simctl create'))).toBe(false)
  })

  test('a simulator is an iPad by its device type, not its name', async () => {
    const sim = (udid: string, name: string, type: string, extra: object = {}) => ({
      udid,
      name,
      state: 'Booted',
      isAvailable: true,
      deviceTypeIdentifier: `com.apple.CoreSimulator.SimDeviceType.${type}`,
      ...extra,
    })
    const on = JSON.stringify({
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-26-1': [
          sim('UDID-PVPAD', 'pvcr-ipad', 'iPad-Pro-13-inch-M5'),
          sim('UDID-PVPHONE', 'pvcr-phone', 'iPhone-17-Pro'),
        ],
      },
    })
    writeFileSync(join(f.dir, '.sims-on.json'), on)
    writeFileSync(join(f.dir, '.up'), '')
    const ipad = await run(['device', 'shutdown', 'ipad', '--json'])
    expect(JSON.parse(ipad.stdout).id).toBe('UDID-PVPAD')
    writeFileSync(join(f.dir, '.up'), '')
    const ios = await run(['device', 'shutdown', 'ios', '--json'])
    expect(JSON.parse(ios.stdout).id).toBe('UDID-PVPHONE')
  })

  test('boot ios --device with a UDID-shaped or serial-shaped name does not create a simulator', async () => {
    for (const name of ['1B2C3D4E-0000-4000-8000-ABCDEF012345', 'emulator-5554', '192.168.1.5:5555']) {
      const r = await run(['device', 'boot', 'ios', '--device', name, '--yes'])
      expect(r.code).toBe(2)
      expect(r.stderr).toContain(`No simulator named "${name}"`)
    }
    expect(argv().some((l) => l.includes('simctl create'))).toBe(false)
  })

  test('boot ios --device with an unavailable simulator of that name errors instead of duplicating', async () => {
    writeFileSync(
      join(f.dir, '.sims-off.json'),
      JSON.stringify({
        devices: {
          'com.apple.CoreSimulator.SimRuntime.iOS-17-0': [
            {
              udid: 'UDID-OLD',
              name: 'pvcr-iphone',
              state: 'Shutdown',
              isAvailable: false,
              deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-15',
            },
          ],
        },
      }),
    )
    const r = await run(['device', 'boot', 'ios', '--device', 'pvcr-iphone', '--yes'])
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('unavailable')
    expect(argv().some((l) => l.includes('simctl create'))).toBe(false)
  })

  test('boot ios --device that creates names the device type and runtime in the prompt', async () => {
    const r = await run(['device', 'boot', 'ios', '--device', 'iPhone 17 Pro X', '--yes'])
    expect(r.code).toBe(0)
    expect(r.stderr + r.stdout).toContain('Create "iPhone 17 Pro X" as iPhone 17 Pro Max on iOS 26.1')
  })

  test('shutdown ios shuts down the booted simulator', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    const r = await run(['device', 'shutdown', 'ios', '--json'])
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({
      id: 'UDID-PHONE',
      name: 'iPhone 17 Pro',
      platform: 'ios',
      wasRunning: true,
    })
    expect(argv()).toContain('xcrun simctl shutdown UDID-PHONE')
  })

  test('shutdown ios --dry-run shuts nothing down', async () => {
    writeFileSync(join(f.dir, '.up'), '')
    const r = await run(['device', 'shutdown', 'ios', '--dry-run'])
    expect(r.code).toBe(0)
    expect(argv().some((l) => l.includes('simctl shutdown'))).toBe(false)
  })

  test('shutdown ios with nothing booted exits 0 with a note', async () => {
    const r = await run(['device', 'shutdown', 'ios'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('is running')
  })

  test('shutdown ios --device by name, already shut down: nothing to do', async () => {
    const r = await run(['device', 'shutdown', 'ios', '--device', 'iPhone 17 Pro', '--json'])
    expect(JSON.parse(r.stdout).wasRunning).toBe(false)
    expect(argv().some((l) => l.includes('simctl shutdown'))).toBe(false)
  })
})
