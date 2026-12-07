import { existsSync, statSync } from 'node:fs'
import { onCleanup } from '../cleanup'
import { ExitCode, KitError } from '../errors'
import { adb, type DeviceEnv, type DeviceTarget, platformOf, quietCapture } from '.'

/** The container each platform writes: the emulator's VP9 WebM, `simctl`'s H.264 QuickTime. */
export const recordingExt = (target: DeviceTarget): 'webm' | 'mov' =>
  platformOf(target) === 'android' ? 'webm' : 'mov'

export interface ScreenRecording {
  file: string
  /** Stop recording and wait until the file is complete. */
  stop(): Promise<void>
  /** Best effort, never throws: end the recording without waiting for the file. */
  cancel(): Promise<void>
}

/** The start argv, for a dry-run plan. */
export function recordCommand(env: DeviceEnv, target: DeviceTarget, device: string, file: string): string[] {
  return platformOf(target) === 'android'
    ? [adb(env), '-s', device, 'emu', 'screenrecord', 'start', '--fps', '60', '--bit-rate', '25M', file]
    : ['xcrun', 'simctl', 'io', device, 'recordVideo', '--codec=h264', '--force', file]
}

const STARTED_MS = 10_000
const FILE_MS = 2_000
const SETTLE_MS = 30_000

async function waitFor(done: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (done()) return true
    await Bun.sleep(50)
  }
  return done()
}

/** The size is above 0 and the same on two polls 500 ms apart: the writer has finished. */
async function waitForStableFile(file: string): Promise<void> {
  const end = Date.now() + SETTLE_MS
  let last = -1
  while (Date.now() < end) {
    const size = existsSync(file) ? statSync(file).size : 0
    if (size > 0 && size === last) return
    last = size
    await Bun.sleep(500)
  }
  throw new KitError(
    `the recording ${file} did not finish writing within ${SETTLE_MS / 1000}s`,
    'Check the file before publishing it',
    ExitCode.failed,
  )
}

interface Handle {
  /** Ask the recorder to finish, and wait for it to exit. */
  end(): Promise<void>
  cancel(): Promise<void>
}

/**
 * Record the screen at native size into `file` (absolute: `adb emu` writes on the host). An emulator
 * or a simulator only: a physical device's `screenrecord` falls back to 720x1280.
 */
export async function startScreenRecording(
  env: DeviceEnv,
  target: DeviceTarget,
  device: string,
  file: string,
): Promise<ScreenRecording> {
  const start = recordCommand(env, target, device, file)
  const handle =
    platformOf(target) === 'android' ? await startAndroid(env, device, file, start) : await startIos(start)
  let done = false
  const unregister = onCleanup(async () => {
    if (!done) await handle.cancel()
  })
  return {
    file,
    async stop() {
      unregister()
      done = true
      await handle.end()
      await waitForStableFile(file)
    },
    async cancel() {
      unregister()
      done = true
      await handle.cancel()
    },
  }
}

async function startAndroid(env: DeviceEnv, device: string, file: string, start: string[]): Promise<Handle> {
  if (!device.startsWith('emulator-')) {
    throw new KitError(
      `${device} is not an emulator: a physical device's screenrecord falls back to 720x1280`,
      'Record on an emulator, or run the flows without --record',
      ExitCode.precondition,
    )
  }
  const stopCmd = [adb(env), '-s', device, 'emu', 'screenrecord', 'stop']
  const { code, stdout } = await quietCapture(start)
  if (code !== 0 || !/\bOK\b/.test(stdout)) {
    throw new KitError(
      `${device} did not start recording: ${stdout.trim() || `adb exit ${code}`}`,
      'Does this emulator build support `adb emu screenrecord`?',
      ExitCode.precondition,
    )
  }
  const handle: Handle = {
    end: async () => {
      await quietCapture(stopCmd)
    },
    cancel: async () => {
      try {
        await quietCapture(stopCmd)
      } catch {}
    },
  }
  if (!(await waitFor(() => existsSync(file), FILE_MS))) {
    await handle.cancel()
    throw new KitError(`${device} started recording but ${file} did not appear`, undefined, ExitCode.failed)
  }
  return handle
}

async function startIos(start: string[]): Promise<Handle> {
  const proc = Bun.spawn(start, { env: process.env, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
  let err = ''
  void (async () => {
    const decoder = new TextDecoder()
    try {
      for await (const chunk of proc.stderr) err += decoder.decode(chunk)
    } catch {}
  })()
  let exited = false
  void proc.exited.then(() => {
    exited = true
  })
  const kill = async (signal: NodeJS.Signals): Promise<void> => {
    if (exited) return
    try {
      proc.kill(signal)
    } catch {}
    await proc.exited
  }
  const started = await waitFor(() => /Recording started/.test(err) || exited, STARTED_MS)
  if (!started || exited) {
    await kill('SIGKILL')
    throw new KitError(
      `simctl recordVideo did not start${err.trim() ? `: ${err.trim()}` : ''}`,
      'Is the simulator booted?',
      ExitCode.failed,
    )
  }
  return {
    end: async () => {
      await kill('SIGINT')
    },
    cancel: async () => {
      if (exited) return
      const t = setTimeout(() => {
        try {
          proc.kill('SIGKILL')
        } catch {}
      }, 3000)
      await kill('SIGINT')
      clearTimeout(t)
    },
  }
}
