import { readFileSync } from 'node:fs'
import { relative } from 'node:path'
import { listRepoCommands } from '../cli/discover'
import type { KitConfig } from '../config/schema'
import { verbs } from '../config/schema'
import type { ChangelogSection } from './changelog-entries'
import { compareVersions } from './kit-copy'
import { bumpPin } from './kitref'
import { verbSpec } from './targets'

/**
 * `kit agents upgrade`: a prompt that has a coding agent apply the changelog entries between two
 * kit releases to this repo. kit works out the range (`planUpgrade`), reads the changelog that
 * ships in the package and lists the repo's own workarounds (`scanOverrides`); the agent does the
 * editing. `kit upgrade` has already moved the pin by the time the prompt is read.
 */

/** `^0.21.0` or `~0.21.0` or `v0.21.0` → `0.21.0`; undefined for `workspace:*`, a tag, `catalog:`. */
export function pinVersion(range: string | undefined): string | undefined {
  return range?.trim().match(/^[\^~=]?\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+\S+)?$/)?.[1]
}

/** The kit range in a manifest's text, undefined when it names none. */
export const manifestRange = (text: string): string | undefined => bumpPin(text, '0.0.0')?.from

/** The manifest as committed at HEAD; undefined without git, a commit or the file in it. */
export function committedManifest(root: string, manifest: string): string | undefined {
  try {
    const proc = Bun.spawnSync(['git', 'show', `HEAD:./${manifest}`], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'ignore',
      stdin: 'ignore',
    })
    return proc.exitCode === 0 ? proc.stdout.toString() : undefined
  } catch {
    return undefined
  }
}

export interface PlanInput {
  /** `--since`, a version. */
  since?: string
  /** The kit version pinned at HEAD, when it can be read. */
  committed?: string
  /** The kit version pinned in the working tree. */
  working: string
  /** `--to`, else the running kit's version. */
  to: string
  /** `--to` was passed: the self-upgrade goes there instead of to npm's latest. */
  toAsked: boolean
  /** npm's latest release; undefined offline. */
  latest?: string
}

export type UpgradePlan =
  /** Hand the agent the entries `from` → `to`. */
  | { action: 'prompt'; from: string; to: string }
  /** Nothing between the two versions. */
  | { action: 'nothing'; version: string }
  /** The pin has not moved and a newer release exists: run `kit upgrade`, then this again from `from`. */
  | { action: 'self-upgrade'; from: string }

/**
 * Where the upgrade starts. An explicit `--since` wins; then the pin at HEAD when the working tree
 * moved it (`kit upgrade` ran, nothing is committed yet). With neither, the pin has not moved: a
 * release newer than it means this command runs the upgrade itself.
 */
export function planUpgrade(input: PlanInput): UpgradePlan {
  const from =
    input.since ?? (input.committed && input.committed !== input.working ? input.committed : undefined)
  if (from !== undefined) {
    return compareVersions(from, input.to) >= 0
      ? { action: 'nothing', version: from }
      : { action: 'prompt', from, to: input.to }
  }
  const target = input.toAsked ? input.to : input.latest
  if (target && compareVersions(input.working, target) < 0) {
    return { action: 'self-upgrade', from: input.working }
  }
  return { action: 'nothing', version: input.working }
}

/** The repo's own overrides of kit: each is a candidate to delete when a release now covers it. */
export interface Overrides {
  /** Repo commands (`.kit/commands/**`), repo-relative, with whether each sets `override: true`. */
  commands: { path: string; override: boolean }[]
  /** Targets that replace a verb or are `kind: 'custom'`. */
  targets: { name: string; custom: boolean; verbs: string[] }[]
}

/** A cheap static scan: a regex over each command file, the config's values. Nothing is imported. */
export function scanOverrides(root: string, config: KitConfig | undefined): Overrides {
  const commands = listRepoCommands(root).map((c) => {
    let text = ''
    try {
      text = readFileSync(c.file, 'utf8')
    } catch {}
    return { path: relative(root, c.file), override: /\boverride\s*:\s*true\b/.test(text) }
  })
  const targets = Object.entries(config?.targets ?? {})
    .map(([name, t]) => ({
      name,
      custom: t.kind === 'custom',
      verbs: verbs.filter((v) => verbSpec(t, v).run !== undefined),
    }))
    .filter((t) => t.custom || t.verbs.length > 0)
  return { commands, targets }
}

export interface UpgradeFacts {
  from: string
  to: string
  /** Versions of the changelog entries in the prompt, newest first. */
  entries: string[]
  /** The manifest that pins kit, repo-relative. */
  manifest: string
  overrides: Overrides
  /** kit's docs as installed (`node_modules/@jordond/kit/docs`), repo-relative; absent when the copy ships none. */
  docs?: string
  /** `KIT_DEV`: the local kit checkout this repo runs instead of its pin. */
  dev?: string
}

/** The `--json` body of a run with nothing to do. */
export const nothingToUpgrade = (version: string) => ({
  ok: true as const,
  from: version,
  to: version,
  entries: [] as string[],
})

export function upgradePrompt(facts: UpgradeFacts, entries: ChangelogSection[], declined?: string): string {
  const { from, to, manifest, overrides } = facts
  const DOCS = `https://github.com/jordond/kit/blob/v${to}/docs`

  const changelog = entries.length
    ? entries.map((e) => e.markdown.replace(/^(#{2,}) /gm, '#$1 ')).join('\n\n')
    : `The changelog has no entry between ${from} and ${to}. Read \`git log v${from}..v${to}\` in https://github.com/jordond/kit instead.`

  const commandList = overrides.commands.length
    ? overrides.commands.map(
        (c) => `- \`${c.path}\`${c.override ? ' (`override: true`: replaces a built-in)' : ''}`,
      )
    : ['- none']
  const targetList = overrides.targets.length
    ? overrides.targets.map(
        (t) =>
          `- target \`${t.name}\`${t.custom ? ": `kind: 'custom'`" : ''}${
            t.verbs.length
              ? `${t.custom ? ', ' : ': '}verb overrides ${t.verbs.map((v) => `\`${v}\``).join(', ')}`
              : ''
          }`,
      )
    : ['- none']

  // DECLINED.md without its title and intro: the list itself, under a heading of the prompt's own.
  const declinedList = declined?.slice(declined.search(/^- /m)).trim()
  const declinedSection = declinedList
    ? [
        '## Requests kit has declined',
        '',
        'kit has decided not to take these. A workaround that one of them covers stays in the repo and is not a kit gap: leave it out of the report, unless the repo has evidence that the reason given no longer holds; then report it with that evidence and the reason it answers.',
        '',
        declinedList,
        '',
      ]
    : []

  const intro = facts.dev
    ? `This repository runs [kit](https://github.com/jordond/kit) from a local checkout (\`KIT_DEV=${facts.dev}\`), ahead of the pin in \`${manifest}\`: apply what changed from ${from} to ${to}. Leave the pin as it is and do not run \`kit upgrade\`; keep \`KIT_DEV\` set for every kit command. `
    : `This repository moved from [kit](https://github.com/jordond/kit) ${from} to ${to}. The pin in \`${manifest}\` is already moved and installed (\`kit upgrade\` ran): do not run it again. `

  return [
    `# Upgrade this repo from kit ${from} to ${to}`,
    '',
    `${intro}Your job is to apply what the releases in between changed: config keys, workflows, repo commands, env, release setup. The docs for this release ${facts.docs ? `ship with kit at \`${facts.docs}\` (search them before you decide kit lacks something), and are also` : 'are'} at ${DOCS}; \`kit <command> --help\` is the reference when you cannot fetch them.`,
    '',
    '## Changelog',
    '',
    `The entries after ${from}, up to and including ${to}, newest first:`,
    '',
    changelog,
    '',
    '## Where this repo replaces kit',
    '',
    'Repo commands (`.kit/commands`):',
    '',
    ...commandList,
    '',
    'Targets in the config:',
    '',
    ...targetList,
    '',
    ...declinedSection,
    '## Leftovers to check',
    '',
    'Tooling a repo wrote before kit covered it. Check each against this repo; remove one only after you have confirmed kit does the same, and leave one that differs on purpose, saying why in the report.',
    '',
    '- What `kit doctor` lists under `leftovers`: follow each hint, including its condition, then run the install so the lockfile is updated.',
    "- Renovate: a `packageRules` entry for `@jordond/kit` or `jordond/kit` in the repo's Renovate config, where `extends` lacks `github>jordond/kit//renovate/default`. Extend the preset and drop the rule unless it sets something the preset does not.",
    "- Worker secrets: a plain name in `env.workerSecrets` that the Worker's code treats as optional (it runs without it). Write `{ name, optional: true }`.",
    `- Gradle (a \`gradle\` target): spotless or ktlint configured in the root build script (kit has \`dev.jordond.kit.lint\`), baseline-profile wiring (\`dev.jordond.kit.android.baseline\`), a task that generates a BuildInfo or Version class (\`dev.jordond.kit.release\` generates one). Read the Gradle plugins page (\`${facts.docs ? `${facts.docs}/gradle.md` : `${DOCS}/gradle.md`}\`) and compare before replacing.`,
    '- Comments, `.env.example` text and docs that name a script, shim or command the repo no longer has.',
    '',
    '## Steps',
    '',
    '1. Read each entry, oldest first. Decide whether it touches this repo: a config key it renames or adds, a workflow input, a `.kit/commands` API, an env variable, the release setup. Apply what does, in this repo. An entry under Breaking is mandatory: the repo does not work on the new release until it is applied.',
    '2. Work through "Leftovers to check", then look for workarounds a new feature now replaces. Check the lists above, every `kind: \'custom\'` target, comments that mention kit (`grep -rn -i kit` in config, workflows and scripts), and hand-rolled scripts that duplicate a kit command. Where an entry covers one, remove the workaround and use the feature. Where no entry does, leave it in place and list it under kit gaps in the report.',
    '3. Check every gap before you report it, and report only the ones that hold. For an override in the config, remove it in the working tree and compare `kit <verb> <target> --dry-run` before and after: the same commands mean kit already does it, so the override goes. For a hand-written step (a script, a workflow step, an ImageMagick pass), look the behaviour up in the docs and in `kit <command> --help` first. A gap you could not check either way is reported as unchecked, with what you would need to check it.',
    '4. Run `kit agents sync` if `AGENTS.md` has the kit block, then `kit doctor`, then `kit check`, then the tests of the targets you touched (`kit test <target>`). Fix what they report; do not silence a check to get past it.',
    '',
    '## Report',
    '',
    'When you finish, tell the user:',
    '',
    '- what changed for each entry, by version, and which entries did not touch this repo;',
    '- what you removed because a release now covers it;',
    '- each workaround that stays because kit still lacks something, as a kit gap: what the repo does by hand, what kit would need to do instead, and the evidence as `file:line`, so it can be filed against kit. This covers every workaround still in the repo, not only those the entries above touch: an override or script that exists because kit has no option for it is a gap even when no release in this range mentions it. Leave out repo commands that are app logic with no kit counterpart.',
    '',
    '## Rules',
    '',
    "- Stop for the user's approval before you commit: show the diff summary and the report, then wait.",
    '- Behaviour stays the same. Do not deploy, release, push or rewrite history.',
    '- Config is values only; look a key up before writing it (an unknown key is dropped with a warning).',
    '',
  ].join('\n')
}
