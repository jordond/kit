import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, posix } from 'node:path'
import { androidApp } from '../app/config'
import { onCleanup } from '../cleanup'
import { adb, type DeviceEnv, type DeviceTarget, platformOf, quietCapture } from '../devices'
import { ExitCode, KitError } from '../errors'
import { childEnv, runPiped } from '../proc'
import { asApp, canRunAs, noBackend, pickBackend, pushOpsAndroid, requireInstalled, shQuote } from './android'
import type { LoadOp } from './config'
import { requireSimulator } from './index'
import { applyOpsIos, containerPath, dataContainer, terminate } from './ios'

/**
 * Files in and out of an app's own storage, for a repo command (a seed flow). The transports are the
 * ones `kit fixture load` uses; paths are relative to the iOS data container or Android
 * `/data/data/<pkg>`, the same convention as `fixtures.files`.
 */

export interface AppFileChanges {
  /** `from` is an absolute path on this machine; a directory's contents replace `to`. */
  copy?: { from: string; to: string }[]
  /** Paths inside the app's storage to delete; fine when absent. */
  remove?: string[]
}

/** Links never travel into app storage: a link to `~/.ssh` or `.env` must not be copied as its target. */
const notLink = (src: string): boolean => !lstatSync(src).isSymbolicLink()

/** `path` inside the app's storage, or a usage error when it is absolute or climbs out. */
function inApp(path: string): string {
  const clean = posix.normalize(path)
  if (path === '' || isAbsolute(path) || clean === '..' || clean.startsWith('../') || clean === '.') {
    throw new KitError(
      `${JSON.stringify(path)} is not a path inside the app's storage`,
      'Use a path relative to the data container (iOS) or /data/data/<package> (Android)',
      ExitCode.usage,
    )
  }
  return clean
}

/**
 * Replace and remove files in the app's storage on a simulator, emulator or debuggable device: the
 * app is stopped first, every `remove` runs, then each `copy` replaces its destination. Under
 * `--dry-run` it logs the plan and writes nothing. Symlinks inside a copied directory are skipped, and
 * a `from` that is itself a symlink is refused. Returns the device id to use afterwards: an
 * emulator can come back under another serial after `adb root`.
 */
export async function pushAppFiles(
  env: DeviceEnv,
  target: DeviceTarget,
  device: string,
  changes: AppFileChanges,
): Promise<{ device: string }> {
  const copies = (changes.copy ?? []).map((c) => {
    if (!isAbsolute(c.from) || !existsSync(c.from)) {
      throw new KitError(`${c.from} is not an existing absolute path`, undefined, ExitCode.usage)
    }
    const stat = lstatSync(c.from)
    if (stat.isSymbolicLink()) {
      throw new KitError(`${c.from} is a symlink`, 'Pass the real file or directory', ExitCode.usage)
    }
    return { from: c.from, to: inApp(c.to), dir: stat.isDirectory() }
  })
  const removes = (changes.remove ?? []).map(inApp)
  await requireSimulator(target, device)
  const android = platformOf(target) === 'android'
  const pkg = android ? androidApp(env.config).packageName : undefined
  if (pkg !== undefined) await requireInstalled(env, device, pkg)
  const container = android ? undefined : await dataContainer(env, device)

  const ops: LoadOp[] = [
    ...removes.map((path): LoadOp => ({ op: 'remove', path })),
    ...copies.flatMap((c, i): LoadOp[] => [
      { op: 'remove', path: c.to },
      { op: 'copy', from: String(i), to: c.to, dir: c.dir },
    ]),
  ]
  if (env.flags.dryRun) {
    // The plan names the caller's `from`, not the staging index the transports use.
    const plan = [
      ...removes.map((path) => `remove ${path}`),
      ...copies.flatMap((c) => [`remove ${c.to}`, `copy ${c.from}${c.dir ? '/' : ''} -> ${c.to}`]),
    ]
    for (const line of plan) env.log.step(line)
    return { device }
  }

  const backend = pkg === undefined ? undefined : await pickBackend(env, device, pkg)
  if (pkg !== undefined && backend === undefined) throw noBackend()
  const staged = mkdtempSync(join(tmpdir(), 'kit-appfiles-'))
  const off = onCleanup(() => rmSync(staged, { recursive: true, force: true }))
  try {
    copies.forEach((c, i) => {
      const to = join(staged, String(i))
      if (c.dir) mkdirSync(to)
      cpSync(c.from, to, { recursive: true, filter: notLink })
    })
    if (backend !== undefined && pkg !== undefined) {
      env.log.step(`stopping ${pkg}`)
      await quietCapture([adb(env), '-s', backend.serial, 'shell', 'am', 'force-stop', pkg])
      await pushOpsAndroid(env, backend, pkg, ops, staged)
      return { device: backend.serial }
    }
    await terminate(env, device)
    applyOpsIos(container!, ops, staged)
    return { device }
  } finally {
    rmSync(staged, { recursive: true, force: true })
    off()
  }
}

/**
 * The text of a file in the app's storage, or undefined when the file is absent. Storage that cannot
 * be reached (not installed, not debuggable, the device gone) throws: absent and unreachable are
 * different answers. Android reads through `run-as` only: it never runs `adb root`, which restarts
 * adbd and can change an emulator's serial.
 */
export async function readAppFile(
  env: DeviceEnv,
  target: DeviceTarget,
  device: string,
  path: string,
): Promise<string | undefined> {
  const rel = inApp(path)
  await requireSimulator(target, device)
  if (platformOf(target) !== 'android') {
    const file = containerPath(await dataContainer(env, device), rel)
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined
  }

  const pkg = androidApp(env.config).packageName
  await requireInstalled(env, device, pkg)
  if (!(await canRunAs(env, device, pkg))) {
    throw new KitError(
      'Reading app files needs run-as, and the installed build is not debuggable',
      'kit app install android',
      ExitCode.precondition,
    )
  }
  const serial = device
  // `./` keeps a name that starts with `-` from being read as an option; run-as starts in the data dir.
  const where = `./${rel}`
  const as = (script: string) => asApp(pkg, script)

  const probe = await runPiped([
    adb(env),
    '-s',
    serial,
    'shell',
    as(`if [ -e ${shQuote(where)} ]; then echo present; else echo absent; fi`),
  ])
  const answer = probe.stdout.trim()
  if (probe.code !== 0 || (answer !== 'present' && answer !== 'absent')) {
    throw new KitError(
      `Could not reach ${pkg}'s storage on ${serial}`,
      (probe.stderr || probe.stdout).trim() || undefined,
      ExitCode.precondition,
    )
  }
  if (answer === 'absent') return undefined

  const proc = Bun.spawn([adb(env), '-s', serial, 'exec-out', as(`cat -- ${shQuote(where)}`)], {
    env: childEnv(),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [bytes, err] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
  ])
  const code = await proc.exited
  if (code !== 0) {
    throw new KitError(`Reading ${rel} from ${serial} failed (exit ${code})`, err.trim() || undefined)
  }
  return new TextDecoder().decode(bytes)
}
