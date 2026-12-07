import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configSchema } from '../../src/config/schema'
import type { DeviceEnv } from '../../src/lib/devices'
import { recordCommand, recordingExt, startScreenRecording } from '../../src/lib/devices/record'
import { ExitCode, KitError } from '../../src/lib/errors'
import { recordingPath } from '../../src/lib/maestro/run'

const dir = mkdtempSync(join(tmpdir(), 'kit-record-'))
const original = process.env.PATH
afterEach(() => {
  process.env.PATH = original
})
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

const env = { root: dir, config: configSchema.parse({ name: 'X' }) } as unknown as DeviceEnv

describe('screen recording', () => {
  test('the container follows the platform', () => {
    expect(recordingExt('android')).toBe('webm')
    expect(recordingExt('ios')).toBe('mov')
    expect(recordingExt('ipad')).toBe('mov')
  })

  test('the start argv per platform', () => {
    const a = recordCommand(env, 'android', 'emulator-5554', '/r/a.webm')
    expect(a.slice(1)).toEqual([
      '-s',
      'emulator-5554',
      'emu',
      'screenrecord',
      'start',
      '--fps',
      '60',
      '--bit-rate',
      '25M',
      '/r/a.webm',
    ])
    expect(recordCommand(env, 'ipad', 'UDID', '/r/a.mov')).toEqual([
      'xcrun',
      'simctl',
      'io',
      'UDID',
      'recordVideo',
      '--codec=h264',
      '--force',
      '/r/a.mov',
    ])
  })

  test('a physical device is refused before anything runs', async () => {
    let e: unknown
    try {
      await startScreenRecording(env, 'android', 'R5CT1234', join(dir, 'x.webm'))
    } catch (err) {
      e = err
    }
    expect(e).toBeInstanceOf(KitError)
    expect((e as KitError).exitCode).toBe(ExitCode.precondition)
    expect((e as KitError).message).toContain('720x1280')
  })

  test('stage files: <suite>.<ext>, then <suite>-2.<ext>', () => {
    expect(recordingPath('rec', 'qa', 'webm', 0)).toBe('rec/qa.webm')
    expect(recordingPath('rec', 'qa', 'webm', 1)).toBe('rec/qa-2.webm')
    expect(recordingPath('rec/x', 'shots', 'mov', 2)).toBe('rec/x/shots-3.mov')
  })

  test('simulator: waits for "Recording started", SIGINT finishes the file', async () => {
    const bin = mkdtempSync(join(dir, 'bin-'))
    const file = join(dir, 'sim.mov')
    writeFileSync(
      join(bin, 'xcrun'),
      `#!/bin/sh
echo "$*" > "${dir}/xcrun.log"
for a; do f=$a; done
echo video > "$f"
echo "Recording started" >&2
trap 'exit 0' INT
while true; do sleep 0.1; done
`,
    )
    chmodSync(join(bin, 'xcrun'), 0o755)
    process.env.PATH = `${bin}:${original}`
    const rec = await startScreenRecording(env, 'ios', 'UDID', file)
    expect(readFileSync(join(dir, 'xcrun.log'), 'utf8')).toContain(
      'simctl io UDID recordVideo --codec=h264 --force',
    )
    await rec.stop()
    expect(existsSync(file)).toBe(true)
  })

  test('simulator: a recorder that exits before it starts fails', async () => {
    const bin = mkdtempSync(join(dir, 'bin-'))
    writeFileSync(join(bin, 'xcrun'), '#!/bin/sh\necho "no such device" >&2\nexit 1\n')
    chmodSync(join(bin, 'xcrun'), 0o755)
    process.env.PATH = `${bin}:${original}`
    await expect(startScreenRecording(env, 'ios', 'UDID', join(dir, 'n.mov'))).rejects.toThrow(
      'no such device',
    )
  })
})
