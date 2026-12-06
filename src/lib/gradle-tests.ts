/**
 * Which of a configured list of Gradle test tasks the machine running kit can run. A project's
 * `test: [':shared:jvmTest', ':shared:iosSimulatorArm64Test']` is shared with CI on Linux, where the
 * Apple tasks cannot run: they are dropped with a note instead of failing the build.
 */

export interface Host {
  platform: string
  arch: string
}

export const currentHost = (): Host => ({ platform: process.platform, arch: process.arch })

/** Tasks left out of a run, and why: noted on stderr and listed under `skipped` in `--json`. */
export interface Skipped {
  target: string
  tasks: string[]
  reason: string
}

/**
 * A Kotlin/Native Apple test task with an explicit architecture (`<target>Test`, Kotlin Gradle
 * plugin naming): `iosSimulatorArm64Test`, `iosX64Test`, `iosArm64Test`, `macosArm64Test`,
 * `macosX64Test`, and the tvos and watchos equivalents. Aggregates (`iosTest`, `macosTest`,
 * `allTests`) are not matched: they run whatever the host has.
 */
const APPLE_TEST = /^(?:ios|macos|tvos|watchos)(?:Simulator)?(?:Arm64|X64|Arm32|DeviceArm64)Test$/

/** Whether `task` (a name or a project path) is an Apple target's test task. */
export const isAppleTest = (task: string): boolean => APPLE_TEST.test(task.slice(task.lastIndexOf(':') + 1))

/**
 * `tasks` without the Apple test tasks when the host is not macOS (on macOS all stay: an x64 binary
 * runs under Rosetta). Each drop is recorded in `skipped`.
 */
export function dropUnrunnable(tasks: string[], host: Host, target: string, skipped?: Skipped[]): string[] {
  if (host.platform === 'darwin') return tasks
  const dropped = tasks.filter(isAppleTest)
  if (!dropped.length) return tasks
  skipped?.push({ target, tasks: dropped, reason: `Apple targets need macOS, this host is ${host.platform}` })
  return tasks.filter((t) => !isAppleTest(t))
}
