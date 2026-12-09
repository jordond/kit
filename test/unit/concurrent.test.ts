import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Lane, runConcurrent } from '../../src/lib/concurrent'

const tmp = mkdtempSync(join(tmpdir(), 'kit-concurrent-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

let n = 0
/** A scratch dir per test, and a `sh -c` command in it. */
const scratch = () => {
  const dir = join(tmp, String(n++))
  Bun.spawnSync(['mkdir', '-p', dir])
  return dir
}
const sh = (cwd: string, script: string, mute?: RegExp) => ({
  title: script,
  cmd: ['sh', '-c', script],
  cwd,
  mute,
})
/** Running: signal 0 reaches it and, on Linux, it is not a zombie waiting for a reaper. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  if (!existsSync(`/proc/${pid}/stat`)) return true
  try {
    // The state follows the parenthesised command name.
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] !== 'Z'
  } catch {
    return false
  }
}
/** Gone within a second: a SIGTERM to the group is sent, not yet acted on. */
const gone = async (pid: number): Promise<boolean> => {
  const end = Date.now() + 1000
  while (alive(pid) && Date.now() < end) await Bun.sleep(25)
  return !alive(pid)
}
const pidOf = (dir: string, name: string) => Number(readFileSync(join(dir, name), 'utf8').trim())
const run = async (lane: Lane) => {
  const out: string[] = []
  const results = await runConcurrent([lane], { write: (s) => out.push(s) })
  return { code: results[0]!.code, out: out.join('') }
}

describe('runConcurrent with watchers', () => {
  test('a one-shot watcher that writes the ready file and exits 0 is ready', async () => {
    const d = scratch()
    const r = await run({
      name: 'api',
      watch: [sh(d, 'touch ready')],
      ready: { file: join(d, 'ready'), timeoutMs: 5000 },
      commands: [sh(d, 'echo ran > ran')],
    })
    expect(r.code).toBe(0)
    expect(existsSync(join(d, 'ran'))).toBe(true)
  })

  test('a one-shot watcher that exits 0 without the signal fails the lane', async () => {
    const d = scratch()
    const r = await run({
      name: 'api',
      watch: [sh(d, 'true')],
      ready: { file: join(d, 'never'), timeoutMs: 5000 },
      commands: [sh(d, 'echo ran > ran')],
    })
    expect(r.code).toBe(1)
    expect(r.out).toContain('watch exited before it was ready')
    expect(existsSync(join(d, 'ran'))).toBe(false)
  })

  test('ready.line matches a muted watcher line and a bare \\r progress stream', async () => {
    const d = scratch()
    const r = await run({
      name: 'api',
      watch: [sh(d, "printf 'step 1\\rstep 2\\rbuilt ok\\r'; exec sleep 30", /built/)],
      ready: { line: /built ok/, timeoutMs: 5000 },
      commands: [sh(d, 'echo ran > ran')],
    })
    expect(r.code).toBe(0)
    expect(existsSync(join(d, 'ran'))).toBe(true)
    expect(r.out).not.toContain('built ok')
  })

  test('a watcher that ignores TERM is killed after the grace period', async () => {
    const d = scratch()
    const started = Date.now()
    const r = await run({
      name: 'api',
      watch: [sh(d, "echo $$ > pid; trap '' TERM; while true; do sleep 1; done")],
      commands: [sh(d, 'sleep 1')],
    })
    expect(r.code).toBe(0)
    expect(Date.now() - started).toBeLessThan(12_000)
    expect(await gone(pidOf(d, 'pid'))).toBe(true)
  }, 20_000)

  test('a watcher with a background child is fully gone after the main command ends', async () => {
    const d = scratch()
    const r = await run({
      name: 'api',
      watch: [sh(d, 'sleep 300 & echo $! > child; echo $$ > pid; wait')],
      commands: [sh(d, 'sleep 1')],
    })
    expect(r.code).toBe(0)
    expect(await gone(pidOf(d, 'pid'))).toBe(true)
    expect(await gone(pidOf(d, 'child'))).toBe(true)
  })

  test('a main command that cannot be spawned stops the watchers', async () => {
    const d = scratch()
    const r = await run({
      name: 'api',
      watch: [sh(d, 'echo $$ > pid; touch ready; exec sleep 300')],
      ready: { file: join(d, 'ready'), timeoutMs: 5000 },
      commands: [{ title: 'x', cmd: ['/nonexistent/kit-test-bin'], cwd: d }],
    })
    expect(r.code).toBe(1)
    expect(await gone(pidOf(d, 'pid'))).toBe(true)
  })

  test('a timeout stops a watcher that ignores TERM too', async () => {
    const d = scratch()
    const r = await run({
      name: 'api',
      watch: [sh(d, "echo $$ > pid; trap '' TERM; while true; do sleep 1; done")],
      ready: { file: join(d, 'never'), timeoutMs: 1000 },
      commands: [sh(d, 'echo ran > ran')],
    })
    expect(r.code).toBe(1)
    expect(r.out).toContain('watch not ready after 1s')
    expect(await gone(pidOf(d, 'pid'))).toBe(true)
    expect(existsSync(join(d, 'ran'))).toBe(false)
  }, 20_000)
})
