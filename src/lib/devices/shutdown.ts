import { ExitCode, KitError } from '../errors'
import {
  adb,
  type DeviceEnv,
  type DeviceInfo,
  type DeviceTarget,
  listAllDevices,
  listAndroidDevices,
  quietCapture,
} from './index'

/** How long a closing emulator may keep its adb serial before kit gives up waiting. */
const SERIAL_GONE_MS = 30_000

/**
 * The simulator or emulator to shut down: `--device` (a name or id) or the one booted device of the
 * target. Physical devices are refused. Undefined when nothing is running and nothing was named.
 */
export async function pickShutdownTarget(
  env: Pick<DeviceEnv, 'root' | 'config'>,
  target: DeviceTarget,
  name?: string,
): Promise<DeviceInfo | undefined> {
  const all = await listAllDevices(env, target)
  if (name !== undefined && name !== '') {
    const found = all.find((d) => d.id === name) ?? all.find((d) => d.name === name)
    if (found === undefined) {
      throw new KitError(
        `No simulator or emulator "${name}" to shut down`,
        'kit shuts down simulators and emulators only, never a connected phone; see `kit device list`',
        ExitCode.usage,
      )
    }
    if (found.kind === 'physical') {
      throw new KitError(
        `${found.name} (${found.id}) is a physical device`,
        'kit device shutdown only works on simulators and emulators',
        ExitCode.usage,
      )
    }
    return found
  }
  const booted = all.filter((d) => d.state === 'booted' && d.kind !== 'physical')
  if (booted.length > 1) {
    throw new KitError(
      `Several ${target} devices are running: ${booted.map((d) => `${d.name} (${d.id})`).join(', ')}`,
      'Pick one with --device <name|id>',
      ExitCode.usage,
    )
  }
  return booted[0]
}

/** The argv that shuts a device down. */
export function shutdownCommand(env: Pick<DeviceEnv, 'root' | 'config'>, device: DeviceInfo): string[] {
  return device.platform === 'android'
    ? [adb(env), '-s', device.id, 'emu', 'kill']
    : ['xcrun', 'simctl', 'shutdown', device.id]
}

/**
 * Shut a running device down. An emulator keeps its adb serial while it closes and the next one
 * would be handed it, so wait until the serial is gone.
 */
export async function shutdownDevice(
  env: Pick<DeviceEnv, 'root' | 'config'>,
  device: DeviceInfo,
): Promise<void> {
  const { code } = await quietCapture(shutdownCommand(env, device))
  if (code !== 0) throw new KitError(`Could not shut down ${device.name} (${device.id})`)
  if (device.platform !== 'android') return
  const deadline = Date.now() + SERIAL_GONE_MS
  while ((await listAndroidDevices(env)).some((d) => d.id === device.id)) {
    if (Date.now() >= deadline) {
      throw new KitError(`${device.id} was still listed by adb after ${SERIAL_GONE_MS / 1000}s`)
    }
    await Bun.sleep(500)
  }
}
