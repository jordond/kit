import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isCI } from './pm'

/** A Kotlin toolchain platform that is an iOS simulator (`iosSimulatorArm64`, `iosX64Simulator`). */
export const isIosSimulatorPlatform = (platform: string): boolean => /^ios.*Simulator/i.test(platform)

/** The xcconfig text: the repo's own `XCODE_XCCONFIG_FILE` first when it set one, then signing off. */
export function unsignedXcconfig(existing: string | undefined): string {
  return `${existing ? `#include "${existing}"\n` : ''}CODE_SIGNING_ALLOWED = NO\n`
}

/**
 * Whether `kit build` compiles unsigned: CI, with `-p` platforms that are all iOS simulators. A
 * runner has no signing identity, and a project on Automatic signing with entitlements cannot sign
 * without one; a simulator build needs no signature to compile. (`kit app build` is not this: an app
 * that is run needs its entitlements.)
 */
export function wantsUnsignedSimulator(
  platforms: readonly string[] | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isCI(env) && !!platforms?.length && platforms.every(isIosSimulatorPlatform)
}

/**
 * The environment of an unsigned simulator compile: `XCODE_XCCONFIG_FILE` naming a temp xcconfig
 * that turns code signing off after any xcconfig the environment already named. Written once per
 * process and removed when it exits.
 */
let written: { existing: string | undefined; file: string } | undefined
export function unsignedSimulatorEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const existing = env.XCODE_XCCONFIG_FILE || undefined
  if (!written || written.existing !== existing) {
    const dir = mkdtempSync(join(tmpdir(), 'kit-xcconfig-'))
    const file = join(dir, 'unsigned.xcconfig')
    writeFileSync(file, unsignedXcconfig(existing))
    process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
    written = { existing, file }
  }
  return { XCODE_XCCONFIG_FILE: written.file }
}
