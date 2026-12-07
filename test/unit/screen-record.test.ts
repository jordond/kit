import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configSchema } from '../../src/config/schema'
import type { DeviceEnv } from '../../src/lib/devices'
import { mkdirSync } from 'node:fs'
import { recordCommand, recordingExt, startScreenRecording } from '../../src/lib/devices/record'
import { ExitCode, KitError } from '../../src/lib/errors'
import { recordingPath } from '../../src/lib/maestro/run'

const dir = mkdtempSync(join(tmpdir(), 'kit-record-'))
const original = process.env.PATH
afterEach(() => {
  process.env.PATH = original
})
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

/** A stand-in `ffprobe` that reads any file: the fake recordings are not videos. */
const probe = (bin: string): void => {
  writeFileSync(join(bin, 'ffprobe'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(bin, 'ffprobe'), 0o755)
}

const env = {
  root: dir,
  config: configSchema.parse({ name: 'X' }),
  flags: { verbose: false },
  log: { step() {} },
} as unknown as DeviceEnv

describe('screen recording', () => {
  test('the container follows the platform', () => {
    expect(recordingExt('android')).toBe('mp4')
    expect(recordingExt('ios')).toBe('mov')
    expect(recordingExt('ipad')).toBe('mov')
  })

  test('the start argv per platform', () => {
    const a = recordCommand(env, 'android', 'emulator-5554', '/r/a.mp4')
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
      '--time-limit',
      '180',
      '/r/a.mp4',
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
      await startScreenRecording(env, 'android', 'R5CT1234', join(dir, 'x.mp4'))
    } catch (err) {
      e = err
    }
    expect(e).toBeInstanceOf(KitError)
    expect((e as KitError).exitCode).toBe(ExitCode.precondition)
    expect((e as KitError).message).toContain('720x1280')
  })

  test('android: removes a stale file, creates the dir, and a stop that is not OK fails and cancels', async () => {
    const bin = mkdtempSync(join(dir, 'bin-'))
    const calls = join(dir, 'adb.log')
    writeFileSync(
      join(bin, 'adb'),
      `#!/bin/sh
echo "$*" >> "${calls}"
case "$*" in
  *"screenrecord start"*) for a; do f=$a; done; [ -s "$f" ] && echo STALE >> "${calls}"; echo new > "$f"; echo OK ;;
  *"screenrecord stop"*) echo "KO: not recording" ;;
esac
`,
    )
    chmodSync(join(bin, 'adb'), 0o755)
    probe(bin)
    process.env.PATH = `${bin}:${original}`
    const file = join(dir, 'fresh', 'sub', 'a.mp4')
    mkdirSync(join(dir, 'fresh', 'sub'), { recursive: true })
    writeFileSync(file, 'old video')
    const rec = await startScreenRecording(env, 'android', 'emulator-5554', file)
    await expect(rec.stop()).rejects.toThrow('KO: not recording')
    const log = readFileSync(calls, 'utf8')
    expect(log).not.toContain('STALE')
    // stop failed once in end(), and the catch cancelled: two stop calls.
    expect(log.match(/screenrecord stop/g)).toHaveLength(2)
  })

  describe('android replies', () => {
    /** A fake adb: `startReply(ext)` is what `screenrecord start` prints for a `.mp4`/`.webm` target. */
    const fakeAdb = (startBody: string, stopReply: string): string => {
      const bin = mkdtempSync(join(dir, 'bin-'))
      const calls = join(bin, 'calls.log')
      writeFileSync(
        join(bin, 'adb'),
        `#!/bin/sh
echo "$*" >> "${calls}"
case "$*" in
  *"screenrecord start"*) for a; do f=$a; done; ext="\${f##*.}"; ${startBody} ;;
  *"screenrecord stop"*) printf '%s\\n' '${stopReply}'; echo OK ;;
esac
`,
      )
      chmodSync(join(bin, 'adb'), 0o755)
      probe(bin)
      process.env.PATH = `${bin}:${original}`
      return calls
    }
    const accept = 'echo video > "$f"; echo OK; echo OK'
    const onlyWebm = `if [ "$ext" = webm ]; then ${accept}; else echo "KO: file must have a .webm extension"; echo OK; fi`

    test('.mp4 is accepted, and the trailing bare OK line is tolerated', async () => {
      const calls = fakeAdb(accept, 'OK')
      const rec = await startScreenRecording(env, 'android', 'emulator-5554', join(dir, 'm', 'a.mp4'))
      expect(rec.file.endsWith('a.mp4')).toBe(true)
      await rec.stop()
      expect(readFileSync(calls, 'utf8').match(/screenrecord start/g)).toHaveLength(1)
    })

    test('an extension KO retries once with .webm, and the handle reports it', async () => {
      const calls = fakeAdb(onlyWebm, 'OK')
      const rec = await startScreenRecording(env, 'android', 'emulator-5554', join(dir, 'w', 'a.mp4'))
      expect(rec.file).toBe(join(dir, 'w', 'a.webm'))
      await rec.stop()
      expect(readFileSync(calls, 'utf8').match(/screenrecord start/g)).toHaveLength(2)
    })

    test('any other KO fails without a retry', async () => {
      const calls = fakeAdb('echo "KO: no space left"; echo OK', 'OK')
      await expect(
        startScreenRecording(env, 'android', 'emulator-5554', join(dir, 'k', 'a.mp4')),
      ).rejects.toThrow('KO: no space left')
      expect(readFileSync(calls, 'utf8').match(/screenrecord start/g)).toHaveLength(1)
    })

    test('"already stopped" on stop means nothing was recording: the stop fails', async () => {
      fakeAdb(accept, 'OK: recording is already stopped.')
      const rec = await startScreenRecording(env, 'android', 'emulator-5554', join(dir, 's', 'a.mp4'))
      await expect(rec.stop()).rejects.toThrow('already stopped')
    })
  })

  test('helper creates a missing parent dir', async () => {
    const bin = mkdtempSync(join(dir, 'bin-'))
    writeFileSync(
      join(bin, 'xcrun'),
      `#!/bin/sh
for a; do f=$a; done
echo v > "$f"
echo "Recording started" >&2
trap 'exit 0' INT
while true; do sleep 0.1; done
`,
    )
    chmodSync(join(bin, 'xcrun'), 0o755)
    probe(bin)
    process.env.PATH = `${bin}:${original}`
    const file = join(dir, 'newdir', 'x.mov')
    const rec = await startScreenRecording(env, 'ios', 'UDID', file)
    await rec.stop()
    expect(existsSync(file)).toBe(true)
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
    probe(bin)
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
    probe(bin)
    process.env.PATH = `${bin}:${original}`
    await expect(startScreenRecording(env, 'ios', 'UDID', join(dir, 'n.mov'))).rejects.toThrow(
      'no such device',
    )
  })
})
