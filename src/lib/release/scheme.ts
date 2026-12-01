import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { KitConfig } from '../../config/schema'

/**
 * fastlane reads schemes from the `.xcscheme` files on disk, not the ones xcodebuild creates on the
 * fly for each target. With no file it falls back to the project's name and the build fails on a
 * scheme nobody configured. A Kotlin toolchain project keeps its scheme out of git (the toolchain
 * writes it on every iOS build), so a fresh checkout that goes straight to fastlane has none.
 */

export interface SchemeTarget {
  /** The PBXNativeTarget's object id. */
  id: string
  name: string
  /** The built product's file name (`App.app`). */
  product: string
}

export type SchemeState =
  /** The shared scheme file is there. */
  | { file: string; state: 'present' }
  /** No file, and the project has a target of the scheme's name to write one for. */
  | { file: string; state: 'creatable'; target: SchemeTarget }
  | { file: string; state: 'missing'; problem: string }

const unquote = (s: string) => (s.startsWith('"') ? s.slice(1, -1).replace(/\\(.)/g, '$1') : s)
const VALUE = String.raw`("(?:[^"\\]|\\.)*"|[^;\s]+)`

/** The native targets of a pbxproj, with the product each builds. */
export function nativeTargets(pbxproj: string): SchemeTarget[] {
  const out: SchemeTarget[] = []
  const targets = /([0-9A-F]{24})\s*(?:\/\*[^\n]*?\*\/\s*)?=\s*\{\s*isa = PBXNativeTarget;([\s\S]*?)\};/g
  for (const [, id, body] of pbxproj.matchAll(targets)) {
    const name = body!.match(new RegExp(String.raw`\bname = ${VALUE};`))?.[1]
    const ref = body!.match(/\bproductReference = ([0-9A-F]{24})/)?.[1]
    if (!name || !ref) continue
    const file = pbxproj.match(
      new RegExp(
        String.raw`${ref}\s*(?:/\*[^\n]*?\*/\s*)?=\s*\{isa = PBXFileReference;[^\n]*?\bpath = ${VALUE};`,
      ),
    )?.[1]
    if (file) out.push({ id: id!, name: unquote(name), product: unquote(file) })
  }
  return out
}

/** `release.ios.project` when it is an .xcodeproj with a pbxproj on disk; a workspace has no targets. */
function projectDir(root: string, config: KitConfig): string | undefined {
  const project = config.release?.ios?.project
  if (!project?.endsWith('.xcodeproj')) return undefined
  const dir = join(root, project)
  return existsSync(join(dir, 'project.pbxproj')) ? dir : undefined
}

/** True when the config names an .xcodeproj whose pbxproj exists on disk. */
export function schemeApplies(root: string, config: KitConfig): boolean {
  return projectDir(root, config) !== undefined
}

/** Where `release.ios.scheme` stands, without writing anything. Undefined when not applicable. */
export function schemeState(root: string, config: KitConfig): SchemeState | undefined {
  const dir = projectDir(root, config)
  if (!dir) return undefined
  const ios = config.release!.ios!
  const rel = join(ios.project, 'xcshareddata', 'xcschemes', `${ios.scheme}.xcscheme`)
  if (existsSync(join(root, rel))) return { file: rel, state: 'present' }
  const targets = nativeTargets(readFileSync(join(dir, 'project.pbxproj'), 'utf8'))
  const target = targets.find((t) => t.name === ios.scheme)
  if (target) return { file: rel, state: 'creatable', target }
  const names = targets.map((t) => `"${t.name}"`).join(', ') || 'none'
  return {
    file: rel,
    state: 'missing',
    problem: `release.ios.scheme "${ios.scheme}" is not a shared scheme: ${rel} does not exist, and ${ios.project} has no target named "${ios.scheme}" to write one for (targets: ${names}). fastlane would build the project's name instead.`,
  }
}

/** A schemes folder that holds scheme files, none of them the configured scheme's. */
export interface StrayScheme {
  /** Repo-relative schemes folder. */
  dir: string
  scheme: string
  /** The `.xcscheme` files found there, sorted. */
  found: string[]
}

/**
 * The configured Xcode projects (`app.ios`, `release.ios`) whose shared schemes folder has scheme
 * files but not `<scheme>.xcscheme`. `xcodebuild -scheme <scheme>` then fails with "does not contain a
 * scheme named", and nothing writes the missing file: the Kotlin toolchain only fills an empty
 * folder. A renamed copy of the scheme is the usual cause.
 */
export function strayScheme(root: string, config: KitConfig): StrayScheme | undefined {
  const app = config.app?.ios
  const release = config.release?.ios
  const pairs = [
    { project: app?.project ?? release?.project, scheme: app?.scheme ?? release?.scheme },
    { project: release?.project, scheme: release?.scheme },
  ]
  for (const { project, scheme } of pairs) {
    if (!project?.endsWith('.xcodeproj') || !scheme) continue
    const dir = join(project, 'xcshareddata', 'xcschemes')
    let found: string[]
    try {
      found = readdirSync(join(root, dir))
        .filter((f) => f.endsWith('.xcscheme'))
        .sort()
    } catch {
      continue
    }
    if (found.length && !found.includes(`${scheme}.xcscheme`)) return { dir, scheme, found }
  }
  return undefined
}

export const SCHEME_HINT =
  "Share the scheme in Xcode (Manage Schemes → Shared) and commit it, or set release.ios.scheme to a target's name"

const xml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** The scheme the Kotlin toolchain writes for the app target: Debug to run and test, Release to archive. */
export function defaultScheme(target: SchemeTarget, container: string): string {
  const ref = (indent: string) =>
    [
      '<BuildableReference',
      '   BuildableIdentifier = "primary"',
      `   BlueprintIdentifier = "${xml(target.id)}"`,
      `   BuildableName = "${xml(target.product)}"`,
      `   BlueprintName = "${xml(target.name)}"`,
      `   ReferencedContainer = "container:${xml(container)}">`,
      '</BuildableReference>',
    ]
      .map((l) => indent + l)
      .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<Scheme
   LastUpgradeVersion = "1640"
   version = "1.7">
   <BuildAction
      parallelizeBuildables = "YES"
      buildImplicitDependencies = "YES"
      buildArchitectures = "Automatic">
      <BuildActionEntries>
         <BuildActionEntry
            buildForTesting = "YES"
            buildForRunning = "YES"
            buildForProfiling = "YES"
            buildForArchiving = "YES"
            buildForAnalyzing = "YES">
${ref('            ')}
         </BuildActionEntry>
      </BuildActionEntries>
   </BuildAction>
   <TestAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      shouldUseLaunchSchemeArgsEnv = "YES"
      shouldAutocreateTestPlan = "YES">
      <Testables>
      </Testables>
   </TestAction>
   <LaunchAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      launchStyle = "0"
      useCustomWorkingDirectory = "NO"
      ignoresPersistentStateOnLaunch = "NO"
      debugDocumentVersioning = "YES"
      debugServiceExtension = "internal"
      allowLocationSimulation = "YES">
      <BuildableProductRunnable
         runnableDebuggingMode = "0">
${ref('         ')}
      </BuildableProductRunnable>
   </LaunchAction>
   <ProfileAction
      buildConfiguration = "Release"
      shouldUseLaunchSchemeArgsEnv = "YES"
      savedToolIdentifier = ""
      useCustomWorkingDirectory = "NO"
      debugDocumentVersioning = "YES">
      <BuildableProductRunnable
         runnableDebuggingMode = "0">
${ref('         ')}
      </BuildableProductRunnable>
   </ProfileAction>
   <AnalyzeAction
      buildConfiguration = "Debug">
   </AnalyzeAction>
   <ArchiveAction
      buildConfiguration = "Release"
      revealArchiveInOrganizer = "YES">
   </ArchiveAction>
</Scheme>
`
}

/**
 * Make sure `release.ios.scheme` is a shared scheme on disk, writing the default one when the file is
 * missing and the project has the target. An existing file is never touched. Returns the state found
 * (`creatable` means it was just written).
 */
export function ensureScheme(root: string, config: KitConfig): SchemeState | undefined {
  const s = schemeState(root, config)
  if (s?.state !== 'creatable') return s
  const path = join(root, s.file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, defaultScheme(s.target, basename(config.release!.ios!.project)))
  return s
}
