import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  isIosSimulatorPlatform,
  unsignedSimulatorEnv,
  unsignedXcconfig,
  wantsUnsignedSimulator,
} from '../../src/lib/ios-unsigned'

describe('unsigned iOS simulator compiles', () => {
  test('platforms', () => {
    expect(isIosSimulatorPlatform('iosSimulatorArm64')).toBe(true)
    expect(isIosSimulatorPlatform('iosX64Simulator')).toBe(true)
    expect(isIosSimulatorPlatform('iosArm64')).toBe(false)
    expect(isIosSimulatorPlatform('android')).toBe(false)
  })

  test('only in CI, only for simulator platforms', () => {
    const sim = ['iosSimulatorArm64']
    expect(wantsUnsignedSimulator(sim, { CI: 'true' })).toBe(true)
    expect(wantsUnsignedSimulator(sim, { CI: '1' })).toBe(true)
    expect(wantsUnsignedSimulator(sim, {})).toBe(false)
    expect(wantsUnsignedSimulator(undefined, { CI: 'true' })).toBe(false)
    expect(wantsUnsignedSimulator(['iosSimulatorArm64', 'iosArm64'], { CI: 'true' })).toBe(false)
  })

  test('the xcconfig includes the existing one first', () => {
    expect(unsignedXcconfig(undefined)).toBe('CODE_SIGNING_ALLOWED = NO\n')
    expect(unsignedXcconfig('/ci/heap.xcconfig')).toBe(
      '#include "/ci/heap.xcconfig"\nCODE_SIGNING_ALLOWED = NO\n',
    )
  })

  test('the planned env names a temp xcconfig and leaves process.env alone', () => {
    const before = process.env.XCODE_XCCONFIG_FILE
    const env = unsignedSimulatorEnv({ XCODE_XCCONFIG_FILE: '/ci/heap.xcconfig' })
    expect(readFileSync(env.XCODE_XCCONFIG_FILE!, 'utf8')).toBe(
      '#include "/ci/heap.xcconfig"\nCODE_SIGNING_ALLOWED = NO\n',
    )
    expect(process.env.XCODE_XCCONFIG_FILE).toBe(before)
    expect(readFileSync(unsignedSimulatorEnv({}).XCODE_XCCONFIG_FILE!, 'utf8')).toBe(
      'CODE_SIGNING_ALLOWED = NO\n',
    )
  })
})
