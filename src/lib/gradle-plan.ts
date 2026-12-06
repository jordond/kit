import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { KitConfig, TargetConfig } from '../config/schema'
import { kitDir } from './fastlane'
import { resolveModule } from './module'
import type { PlanOptions, PlannedCommand } from './targets'

/** Planning context of a Gradle command: the repo, its config and the run's options. */
export interface GradleCtx {
  root: string
  config: KitConfig
  opts: PlanOptions
}

/** The task kit registers in every project: all JVM/host test tasks (see the init script). */
export const HOST_TEST_TASK = 'kitHostTest'

/** kit's init script, shipped in the package under `gradle/init/`. */
export const hostTestInitScript = (): string => join(kitDir(), 'gradle', 'init', 'kit-host-test.init.gradle')

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/**
 * The Gradle task that builds or tests one Kotlin Multiplatform platform. Android is the AGP
 * `com.android.kotlin.multiplatform.library` target, which names its tasks differently.
 */
export function gradlePlatformTask(verb: 'build' | 'test', platform: string): string {
  if (platform === 'android') return verb === 'test' ? 'testAndroidHostTest' : 'compileAndroidMain'
  return verb === 'test' ? `${platform}Test` : `compileKotlin${capitalize(platform)}`
}

/**
 * Gradle tasks of a `--module` / `--platform` run: each task, under each module's project path.
 * Without `--platform`, `test` is `kitHostTest` (a KMP module has no `test` task).
 */
export function gradleScopedTasks(c: GradleCtx, verb: 'build' | 'test'): string[] {
  const names = c.opts.platforms?.length
    ? c.opts.platforms.map((p) => gradlePlatformTask(verb, p))
    : [verb === 'test' ? HOST_TEST_TASK : verb]
  const projects = (c.opts.modules ?? []).map((m) => resolveModule(c.root, c.config, m, '--module', 'gradle'))
  return projects.length ? projects.flatMap((m) => names.map((n) => `${m.name}:${n}`)) : names
}

/** Whether a task is kit's `kitHostTest`, bare or under a project path. */
const isHostTest = (t: string): boolean => t === HOST_TEST_TASK || t.endsWith(`:${HOST_TEST_TASK}`)

/** `./gradlew <tasks>` (or `gradle`), with kit's init script when a task needs `kitHostTest`. */
export function gradleCommand(c: GradleCtx, target: TargetConfig, tasks: string[]): PlannedCommand {
  const cwd = resolve(c.root, c.config.gradle?.root ?? target.dir)
  const gradlew = existsSync(join(cwd, 'gradlew')) ? './gradlew' : 'gradle'
  const init = tasks.some(isHostTest) ? ['--init-script', hostTestInitScript()] : []
  const extra = c.opts.extra ?? []
  return { title: `gradle ${tasks.join(' ')}`, cmd: [gradlew, ...init, ...tasks, ...extra], cwd }
}
