import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { onCleanup } from '../cleanup'
import { ExitCode, KitError } from '../errors'
import { adb, type DeviceEnv, type DeviceTarget, platformOf, quietCapture } from '.'

export { recordingExt } from './recording-ext'

export interface ScreenRecording {
  /** The path actually recorded to: an older emulator falls back from `.mp4` to `.webm`. */
  readonly file: string
  /** Stop recording and wait until the file is complete. */
  stop(): Promise<void>
  /** Best effort, never throws: end the recording without waiting for the file. */
  cancel(): Promise<void>
}

/** The start argv, for a dry-run plan. */
export function recordCommand(env: DeviceEnv, target: DeviceTarget, device: string, file: string): string[] {
  return platformOf(target) === 'android'
    ? [
        adb(env),
        '-s',
        device,
        'emu',
        'screenrecord',
        'start',
        '--fps',
        '60',
        '--bit-rate',
        '25M',
        '--time-limit',
        String(ANDROID_LIMIT_S),
        file,
      ]
    : ['xcrun', 'simctl', 'io', device, 'recordVideo', '--codec=h264', '--force', file]
}

/** The emulator's own cap on one recording: it defaults to and maxes at 180 s. */
export const ANDROID_LIMIT_S = 180
const STARTED_MS = 10_000
const FILE_MS = 2_000
const SETTLE_MS = 30_000
const STOP_MS = 10_000

async function waitFor(done: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (done()) return true
    await Bun.sleep(50)
  }
  return done()
}

/**
 * Wait until the file is above 0 bytes and the same size on two polls 500 ms apart; when `ffprobe` is
 * on PATH it must also read the file. Returns which check passed.
 */
async function waitForFinishedFile(file: string): Promise<string> {
  const end = Date.now() + SETTLE_MS
  let last = -1
  let stable = false
  while (Date.now() < end) {
    const size = existsSync(file) ? statSync(file).size : 0
    if (size > 0 && size === last) {
      stable = true
      break
    }
    last = size
    await Bun.sleep(500)
  }
  const probe = Bun.which('ffprobe', { PATH: process.env.PATH })
  if (stable && !probe) return 'size-stable'
  while (stable && probe && Date.now() < end) {
    const { code } = await quietCapture([probe, '-v', 'error', '-show_entries', 'format=duration', file])
    if (code === 0) return 'size-stable + ffprobe'
    await Bun.sleep(500)
  }
  throw new KitError(
    `the recording ${file} did not finish writing within ${SETTLE_MS / 1000}s`,
    'Check the file before publishing it',
    ExitCode.failed,
  )
}

/** A physical Android device is refused: its `screenrecord` falls back to 720x1280. */
export function requireRecordable(target: DeviceTarget, device: string): void {
  if (platformOf(target) === 'android' && !device.startsWith('emulator-')) {
    throw new KitError(
      `--record needs an emulator, and ${device} is a physical device (its screenrecord falls back to 720x1280)`,
      'Run on an emulator, or run without --record',
      ExitCode.precondition,
    )
  }
}

interface Handle {
  /** Where it records; `begin()` may change it. */
  readonly file: string
  /** Start recording. Safe to `cancel()` while it runs. */
  begin(): Promise<void>
  /** Ask the recorder to finish; throws when it cannot. */
  end(): Promise<void>
  /** Best effort, never throws. */
  cancel(): Promise<void>
}

const note = (env: DeviceEnv, msg: string): void => {
  if (env.flags.verbose) env.log.step(msg)
}

/**
 * Record the screen at native size into `file` (absolute: `adb emu` writes on the host). An emulator
 * or a simulator only. The parent dir is created.
 */
export async function startScreenRecording(
  env: DeviceEnv,
  target: DeviceTarget,
  device: string,
  file: string,
): Promise<ScreenRecording> {
  requireRecordable(target, device)
  mkdirSync(dirname(file), { recursive: true })
  const handle =
    platformOf(target) === 'android'
      ? androidHandle(env, device, file)
      : iosHandle(file, recordCommand(env, target, device, file))
  // Registered before anything starts: Ctrl-C during the start waits still ends the recorder.
  let finished = false
  const unregister = onCleanup(async () => {
    if (!finished) await handle.cancel()
  })
  const cancel = async (): Promise<void> => {
    finished = true
    unregister()
    await handle.cancel()
  }
  try {
    await handle.begin()
  } catch (e) {
    await cancel()
    throw e
  }
  return {
    get file() {
      return handle.file
    },
    async stop() {
      try {
        await handle.end()
        note(env, `recording finished: ${await waitForFinishedFile(handle.file)}`)
      } catch (e) {
        await cancel()
        throw e
      }
      finished = true
      unregister()
    },
    cancel,
  }
}

/** The emulator's reply: its first non-empty line (adb adds a bare `OK` of its own after it). */
const firstLine = (stdout: string): string =>
  stdout
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean) ?? ''

function androidHandle(env: DeviceEnv, device: string, wanted: string): Handle {
  const stopCmd = [adb(env), '-s', device, 'emu', 'screenrecord', 'stop']
  let file = wanted
  const reply = async (cmd: string[]): Promise<string> => {
    const { code, stdout } = await quietCapture(cmd)
    return firstLine(stdout) || (code === 0 ? '' : `adb exit ${code}`)
  }
  const startAt = async (path: string): Promise<string> => {
    // A stale file would pass both waits at once.
    rmSync(path, { force: true })
    return await reply(recordCommand(env, 'android', device, path))
  }
  return {
    get file() {
      return file
    },
    async begin() {
      let got = await startAt(file)
      // Older emulators take only `.webm`, and say so with a KO about the extension.
      if (got.startsWith('KO') && /extension/i.test(got) && file.endsWith('.mp4')) {
        note(env, `${device} refused .mp4 (${got}); trying .webm`)
        file = `${file.slice(0, -'.mp4'.length)}.webm`
        got = await startAt(file)
      }
      if (!got.startsWith('OK')) {
        throw new KitError(
          `${device} did not start recording: ${got || 'no reply'}`,
          'Does this emulator build support `adb emu screenrecord`?',
          ExitCode.precondition,
        )
      }
      if (!(await waitFor(() => existsSync(file), FILE_MS))) {
        note(env, `${file} not there ${FILE_MS / 1000}s after the emulator said OK; going on`)
      }
    },
    async end() {
      const got = await reply(stopCmd)
      // "OK: recording is already stopped." means nothing was recording.
      if (got !== 'OK') {
        throw new KitError(
          `${device} did not stop a recording: ${got || 'no reply'}`,
          undefined,
          ExitCode.failed,
        )
      }
    },
    async cancel() {
      try {
        await quietCapture(stopCmd)
      } catch {}
    },
  }
}

function iosHandle(file: string, start: string[]): Handle {
  let proc: Bun.Subprocess<'ignore', 'ignore', 'pipe'> | undefined
  let exited = false
  let err = ''
  const kill = (signal: NodeJS.Signals): void => {
    try {
      proc?.kill(signal)
    } catch {}
  }
  /** SIGINT, then SIGKILL after `ms`; true when it had to be killed. */
  const interrupt = async (ms: number): Promise<boolean> => {
    if (!proc || exited) return false
    kill('SIGINT')
    let killed = false
    const timer = setTimeout(() => {
      killed = true
      kill('SIGKILL')
    }, ms)
    await proc.exited
    clearTimeout(timer)
    return killed
  }
  return {
    file,
    async begin() {
      proc = Bun.spawn(start, { env: process.env, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
      const p = proc
      void p.exited.then(() => {
        exited = true
      })
      void (async () => {
        const decoder = new TextDecoder()
        try {
          for await (const chunk of p.stderr) err += decoder.decode(chunk)
        } catch {}
      })()
      const started = await waitFor(() => /Recording started/.test(err) || exited, STARTED_MS)
      if (!started || exited) {
        kill('SIGKILL')
        throw new KitError(
          `simctl recordVideo did not start${err.trim() ? `: ${err.trim()}` : ''}`,
          'Is the simulator booted?',
          ExitCode.failed,
        )
      }
    },
    async end() {
      if (await interrupt(STOP_MS)) {
        throw new KitError(
          `simctl recordVideo did not stop within ${STOP_MS / 1000}s and was killed`,
          'The recording may be incomplete',
          ExitCode.failed,
        )
      }
    },
    async cancel() {
      await interrupt(3000)
    },
  }
}
