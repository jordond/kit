import { existsSync } from 'node:fs'
import pc from 'picocolors'
import { interrupted, trackChild } from './cleanup'
import { childEnv } from './proc'
import type { PlannedCommand } from './targets'

/**
 * Run several long-lived commands at once (`kit dev` with no target): one lane per target, each
 * lane's commands in order, every line prefixed with the lane name.
 *
 * - Children get their own process group, so Ctrl-C (forwarded by `cleanup.ts`) stops every tree;
 *   kit waits for all of them and exits 130.
 * - A lane that exits non-zero on its own stops the others (SIGTERM) and the run fails.
 * - A lane that exits 0 just ends; the rest keep running.
 * - A lane with `watch` starts those commands first and, with `ready`, holds its own commands back
 *   until the file exists or a watcher prints a matching line. A watcher that fails kills the lane's
 *   command and fails the lane; when the lane's commands end, its watchers are stopped.
 */

export interface Lane {
  name: string
  commands: PlannedCommand[]
  /** Started before `commands`, and stopped when they end. */
  watch?: PlannedCommand[]
  /** What `commands` wait for; `file` is absolute. Without it they start at once. */
  ready?: { file?: string; line?: RegExp; timeoutMs: number }
}

export interface LaneResult {
  name: string
  code: number
}

// oxlint-disable-next-line no-control-regex -- strips terminal escape sequences
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g

/** Longest unfinished line kept while waiting for its end. */
const MAX_CARRY = 64 * 1024

/** How long a stopped watcher has to exit after SIGTERM before its process group is killed. */
export const WATCHER_GRACE_MS = 5000

const COLORS = [pc.cyan, pc.magenta, pc.green, pc.yellow, pc.blue, pc.red] as const

export async function runConcurrent(
  lanes: Lane[],
  opts: { write?: (s: string) => void } = {},
): Promise<LaneResult[]> {
  const write = opts.write ?? ((s: string) => process.stdout.write(s))
  const width = Math.max(...lanes.map((l) => l.name.length))
  const running = new Set<Bun.Subprocess>()
  let stopping = false

  const stopOthers = () => {
    if (stopping) return
    stopping = true
    for (const p of running) {
      try {
        process.kill(-p.pid, 'SIGTERM')
      } catch {
        // already gone
      }
    }
  }

  const pump = async (
    stream: ReadableStream<Uint8Array>,
    prefix: string,
    mute?: RegExp,
    seen?: (line: string) => void,
  ) => {
    const decoder = new TextDecoder()
    let carry = ''
    // Progress output ends its updates with a bare \r: matching splits on those too.
    let partial = ''
    const emit = (l: string) => {
      if (!mute?.test(l)) write(`${prefix}${l}\n`)
    }
    const see = (text: string) => {
      if (!seen) return
      const parts = (partial + text).split(/\r\n|\r|\n/)
      partial = (parts.pop() ?? '').slice(-MAX_CARRY)
      for (const p of parts) seen(p.replace(ANSI, ''))
    }
    for await (const chunk of stream) {
      const text = decoder.decode(chunk, { stream: true })
      see(text)
      const lines = (carry + text).split(/\r?\n/)
      carry = (lines.pop() ?? '').slice(-MAX_CARRY)
      for (const l of lines) emit(l)
    }
    if (carry) emit(carry)
    if (partial) seen?.(partial.replace(ANSI, ''))
  }

  /** Spawn `c` in its own process group, tracked so Ctrl-C and `stopOthers` reach it. */
  const start = (c: PlannedCommand, prefix: string, seen?: (line: string) => void) => {
    const proc = Bun.spawn([...c.cmd], {
      cwd: c.cwd,
      env: childEnv(c.env),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      detached: true,
    })
    trackChild(proc, true)
    running.add(proc)
    const done = (async () => {
      await Promise.all([
        pump(proc.stdout as ReadableStream<Uint8Array>, prefix, c.mute, seen),
        pump(proc.stderr as ReadableStream<Uint8Array>, prefix, c.mute, seen),
      ])
      const code = await proc.exited
      running.delete(proc)
      return code
    })()
    return { proc, done }
  }

  const kill = (p: Bun.Subprocess, signal: NodeJS.Signals = 'SIGTERM') => {
    if (p.exitCode !== null) return
    try {
      process.kill(-p.pid, signal)
    } catch {
      // already gone
    }
  }

  const runLane = async (lane: Lane, i: number): Promise<LaneResult> => {
    const color = COLORS[i % COLORS.length]!
    const prefix = `${color(lane.name.padEnd(width))} ${pc.dim('│')} `
    let code = 0
    let failure: string | undefined
    let main: Bun.Subprocess | undefined
    let ended = false
    let watcherCode: number | undefined
    let matched = false
    let onReady = () => {}
    let onWatcherFailed = () => {}
    const spec = lane.ready
    const watchers = (lane.watch ?? []).map((c) =>
      start(c, prefix, (line) => {
        if (spec?.line?.test(line)) {
          matched = true
          onReady()
        }
      }),
    )
    const stopWatchers = async () => {
      ended = true
      for (const w of watchers) kill(w.proc)
      // A watcher that traps TERM is killed after a grace period, its whole process group.
      const timer = setTimeout(() => {
        for (const w of watchers) kill(w.proc, 'SIGKILL')
      }, WATCHER_GRACE_MS)
      try {
        await Promise.all(watchers.map((w) => w.done))
      } finally {
        clearTimeout(timer)
      }
    }
    for (const w of watchers) {
      void w.done.then((c) => {
        if (c === 0 || ended || stopping || interrupted()) return
        watcherCode = c
        if (main) kill(main)
        onWatcherFailed()
      })
    }
    try {
      if (watchers.length && spec) {
        const outcome = await new Promise<'ready' | 'timeout' | 'exited'>((resolve) => {
          let poll: ReturnType<typeof setInterval> | undefined
          const finish = (r: 'ready' | 'timeout' | 'exited') => {
            clearTimeout(timer)
            clearInterval(poll)
            resolve(r)
          }
          const timer = setTimeout(() => finish('timeout'), spec.timeoutMs)
          onReady = () => finish('ready')
          onWatcherFailed = () => finish('exited')
          void Promise.all(watchers.map((w) => w.done)).then(() => finish('exited'))
          if (spec.file) {
            const file = spec.file
            if (existsSync(file)) return finish('ready')
            poll = setInterval(() => existsSync(file) && finish('ready'), 250)
          }
        })
        if (outcome === 'timeout') {
          const what = spec.file ?? String(spec.line)
          failure = `watch not ready after ${spec.timeoutMs / 1000}s (${what})`
          code = 1
        } else if (outcome === 'exited' && !stopping && !interrupted()) {
          // Every watcher ended before the ready signal, or one failed. A one-shot watcher that
          // produced the signal and exited 0 is ready.
          const produced = matched || (spec.file !== undefined && existsSync(spec.file))
          if (watcherCode === undefined && !produced) {
            failure = `watch exited before it was ready (${spec.file ?? String(spec.line)})`
            code = 1
          }
        }
      }
      if (code === 0 && watcherCode === undefined) {
        for (const c of lane.commands) {
          if (stopping || interrupted() || watcherCode !== undefined) break
          const p = start(c, prefix)
          main = p.proc
          code = await p.done
          main = undefined
          if (code !== 0) break
        }
      }
    } finally {
      await stopWatchers()
    }
    if (watcherCode !== undefined && !stopping && !interrupted()) {
      failure = `watch exited with ${watcherCode}`
      code = watcherCode
    }
    // Stopped by Ctrl-C or by another lane's failure: not this lane's failure.
    if ((code !== 0 || failure) && !interrupted() && !stopping) {
      write(`${prefix}${pc.red(failure ?? `exited with ${code}`)}\n`)
      stopOthers()
      return { name: lane.name, code }
    }
    return { name: lane.name, code: stopping || interrupted() ? 0 : code }
  }

  const safeLane = async (lane: Lane, i: number): Promise<LaneResult> => {
    try {
      return await runLane(lane, i)
    } catch (e) {
      // A spawn that throws (bad cwd, missing binary) must still stop the other servers.
      write(`${lane.name} ${pc.red(e instanceof Error ? e.message : String(e))}\n`)
      stopOthers()
      return { name: lane.name, code: 1 }
    }
  }
  return await Promise.all(lanes.map(safeLane))
}
