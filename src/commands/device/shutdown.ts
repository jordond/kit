import { defineCommand } from '../../cli/command'

export default defineCommand({
  description: 'Shut down a running simulator or emulator: shutdown <ios|ipad|android>',
  group: 'Develop',
  args: {
    device: {
      type: 'string',
      description: 'Simulator or AVD name, UDID or adb serial (default: the running one)',
    },
  },
  examples:
    'kit device shutdown ios\nkit device shutdown android --device emulator-5554\nkit device shutdown ipad --dry-run --json',
  async run(ctx) {
    const { requireProject } = await import('../../cli/command')
    const { parseTarget, platformOf } = await import('../../lib/devices')
    const { pickShutdownTarget, shutdownCommand, shutdownDevice } = await import('../../lib/devices/shutdown')
    const { emitJson } = await import('../../lib/log')
    const { root, config } = requireProject(ctx)
    const target = parseTarget(ctx.positionals[0], 'device shutdown')
    const platform = platformOf(target)
    const env = { root, config }

    const device = await pickShutdownTarget(env, target, ctx.args.device)
    if (device === undefined) {
      if (ctx.flags.json) emitJson({ id: null, name: null, platform, wasRunning: false })
      else ctx.log.info(`No ${target} simulator or emulator is running`)
      return
    }
    const wasRunning = device.state === 'booted'
    const result = { id: device.id, name: device.name, platform, wasRunning }

    if (wasRunning && ctx.flags.dryRun) {
      if (ctx.flags.json) emitJson(result)
      else ctx.log.step(shutdownCommand(env, device).join(' '))
      return
    }
    if (wasRunning) await shutdownDevice(env, device)
    if (ctx.flags.json) emitJson(result)
    else if (wasRunning) ctx.log.success(`Shut down ${device.name} (${device.id})`)
    else ctx.log.info(`${device.name} (${device.id}) is not running`)
  },
})
