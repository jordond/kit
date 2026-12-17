import { posix } from 'node:path'
import { z } from 'zod'
import { styleRules } from '../lib/storeshots/project'
import { narrowViewport } from '../lib/storeshots/viewport'
import { FOLD_ASPECTS, PLAY_FOLD_MAX, PLAY_FOLD_MIN, PLAY_FOLD_REQUIRED } from '../lib/storeshots/fold'

export const verbs = ['lint', 'format', 'typecheck', 'test', 'build', 'dev', 'deploy'] as const
export type Verb = (typeof verbs)[number]

/** `kit release <name>` built-ins: a service cannot take one of these names. */
export const RESERVED_SERVICE_NAMES = [
  'ios',
  'android',
  'certs',
  'setup',
  'status',
  'promote',
  'rollout',
  'build-values',
  'metadata',
  'rollback',
  'mobile',
] as const

/** Suites that exist without config; `maestro.suites` entries of the same name start from them. */
export const DEFAULT_SUITES: Record<string, { tags: string[]; statusBar?: boolean }> = {
  qa: { tags: ['smoke'] },
  shots: { tags: ['screenshots'], statusBar: true },
}

/** `#rgb`, `#rrggbb` or `#rrggbbaa`. */
const hexColor = z
  .string()
  .regex(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i, 'Expected a hex colour like #1a2b3c')

export const kinds = ['gradle', 'kotlin', 'worker', 'vite', 'astro', 'package', 'docker', 'custom'] as const
export type Kind = (typeof kinds)[number]

export const tracks = ['internal', 'alpha', 'beta', 'prod'] as const
export type Track = (typeof tracks)[number]

/** A command string, or a list run in order. `false` turns a kind's default off. */
/**
 * A module of the native build: its directory relative to the build root (`toolchain.root` or
 * `gradle.root`), e.g. `mobile/android`. A Gradle project path (`:apps:android`) is a location too:
 * the directory `apps/android`. The name the build tool is given follows from the location (Kotlin
 * toolchain: the directory's basename; Gradle: the project path); `{ path, name }` states it when
 * that rule is wrong for the project.
 */
const moduleRef = z.union([
  z.string().min(1),
  z.object({ path: z.string().min(1), name: z.string().min(1).optional() }).strict(),
])

const command = z.union([z.string(), z.array(z.string()), z.literal(false)])
export type CommandValue = z.infer<typeof command>

const verbOverrides = Object.fromEntries(verbs.map((v) => [v, command.optional()])) as Record<
  Verb,
  z.ZodOptional<typeof command>
>

const KOTLIN_NAME = /^[A-Za-z_]\w*$/

const compiles = (s: string): boolean => {
  try {
    new RegExp(s)
    return true
  } catch {
    return false
  }
}

/** A regex source, or a list joined as alternatives; it must compile. */
const muteSource = z
  .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
  .refine(
    (v) => (Array.isArray(v) ? v : [v]).every(compiles),
    'Expected a valid regular expression source (or a list of them)',
  )

/** The fields every verb's object form takes. */
const verbFields = {
  /** The verb's command; defaults to the kind's. */
  run: command.optional(),
  /** kit commands run first, e.g. `env sync`. */
  before: z.array(z.string()).optional(),
  /** Regex source(s): child-output lines that match are dropped (linker noise). */
  mute: muteSource.optional(),
}

/** A verb's value: a command, or `{ run?, before?, mute? }`. */
const verbValue = z.union([command, z.object(verbFields).strict()])

/** `build` also takes `release`: the command of a `--release` / `--apk` build (gradle, kotlin). */
const buildValue = z.union([
  command,
  z
    .object({
      ...verbFields,
      /** Task or command of a release build; absent = the kind's release build. */
      release: z.union([z.string(), z.array(z.string())]).optional(),
    })
    .strict(),
])

/**
 * `dev` also takes `watch` (shell commands started first, in the target dir) and `ready` (what shows
 * the watchers have produced what `run` needs: a file, or an output line).
 */
const devValue = z.union([
  command,
  z
    .object({
      ...verbFields,
      watch: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
      ready: z
        .object({
          /** Path relative to the target `dir`; `run` starts once it exists (it may be stale from an earlier build). */
          file: z.string().min(1).optional(),
          /** Regex source tested against each watcher output line. */
          line: z.string().min(1).refine(compiles, 'Expected a valid regular expression source').optional(),
          /** Seconds to wait before the lane fails. Default 120. */
          timeout: z.number().positive().optional(),
        })
        .strict()
        .refine((r) => (r.file === undefined) !== (r.line === undefined), 'Set exactly one of file or line')
        .optional(),
    })
    .strict()
    .superRefine((d, ctx) => {
      if (d.ready && d.watch === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['ready'],
          message: 'ready needs watch: it waits on the watchers',
        })
      }
      if (d.watch !== undefined && d.run === false) {
        ctx.addIssue({
          code: 'custom',
          path: ['watch'],
          message: 'watch with run: false has nothing to wait for',
        })
      }
    }),
])

const targetVerbs = Object.fromEntries(
  verbs.map((v) => [v, (v === 'build' ? buildValue : v === 'dev' ? devValue : verbValue).optional()]),
) as Record<Exclude<Verb, 'dev'>, z.ZodOptional<typeof buildValue>> & {
  dev: z.ZodOptional<typeof devValue>
}

const target = z
  .object({
    kind: z.enum(kinds),
    dir: z.string(),
    envs: z.array(z.string()).optional(),
    /** `--affected`: repo-relative dirs or globs outside `dir` whose changes also affect this target. */
    paths: z.array(z.string()).optional(),
    /**
     * `--affected` and `kit affected`: `unclaimed: false` selects the target only by files it claims
     * (`dir` or `paths`), never by a changed file no target claims. Default true.
     */
    affected: z.object({ unclaimed: z.boolean().optional() }).strict().optional(),
    ...targetVerbs,
    /**
     * Commands `kit deps update` and `kit deps latest` run in `dir` after they changed a package the
     * target installs (regenerate types, rebuild a lockfile-derived file). `false` turns off the
     * default: a Worker's own `wrangler types` script after a wrangler change.
     */
    afterDeps: command.optional(),
  })
  .strict()
export type TargetConfig = z.output<typeof target>

/**
 * `workspace.lint` and `workspace.format`: a command, or `{ run, files }`. With `files` (dirs or
 * globs as in `targets.<name>.paths`) the command is a tool for those files only: under `--staged` it
 * gets the matching staged files (none = skipped), and targets' own package scripts still run.
 */
const workspaceFiles = z.union([
  command,
  z
    .object({
      run: z.union([z.string(), z.array(z.string())]),
      files: z.array(z.string().min(1)).min(1).optional(),
    })
    .strict(),
])

const workspace = z
  .object({
    ...verbOverrides,
    lint: workspaceFiles.optional(),
    format: workspaceFiles.optional(),
    /** Commands run before lint, typecheck, test and build when the workspace runs (codegen). */
    prepare: command.optional(),
  })
  .strict()

/** Stands for the release secrets kit derives from `release` (ios, android, sentry), wherever a GitHub secret name goes. */
export const RELEASE_SECRETS_TOKEN = '@release'

/** A GitHub secret: its name (the `.env` key of the same name), or `{ name, from }` to take another key's value. */
const githubSecret = z.union([
  // Typed so an editor offers the token; any other string is a secret name.
  z.string().min(1) as unknown as z.ZodType<typeof RELEASE_SECRETS_TOKEN | (string & {})>,
  z.object({ name: z.string().min(1), from: z.string().min(1) }).strict(),
])

/** One secret built from several `.env` lines, written as `KEY=value` lines. */
const githubBundle = z
  .object({
    /** Keys taken by name. */
    pick: z.array(z.string().min(1)).optional(),
    /** Regex tested against each `.env` key (and `KEY=`, so a pattern written for a line works). */
    match: z.string().min(1).optional(),
  })
  .strict()

/**
 * Where `kit env push --github` sends secrets. A list is the repo level; the object form adds
 * environments and bundles.
 */
const githubSecrets = z
  .union([
    z.array(githubSecret),
    z
      .object({
        repo: z.array(githubSecret).optional(),
        environments: z.record(z.string().min(1), z.array(githubSecret)).optional(),
        bundles: z.record(z.string().min(1), githubBundle).optional(),
      })
      .strict(),
  ])
  .superRefine((g, ctx) => {
    const issue = (path: PropertyKey[], message: string) => ctx.addIssue({ code: 'custom', path, message })
    const form = Array.isArray(g) ? { repo: g } : g
    const bundles = form.bundles ?? {}
    for (const [name, b] of Object.entries(bundles)) {
      if (name.startsWith('@')) issue(['bundles', name], 'A bundle name cannot start with @')
      if (!b.pick?.length && !b.match) issue(['bundles', name], 'A bundle needs `pick` or `match`')
      if (b.match) {
        try {
          new RegExp(b.match)
        } catch {
          issue(['bundles', name, 'match'], `Not a regular expression: ${b.match}`)
        }
      }
      for (const [i, key] of (b.pick ?? []).entries()) {
        if (Object.hasOwn(bundles, key)) issue(['bundles', name, 'pick', i], `${key} is a bundle, not a key`)
      }
    }
    const used = new Set<string>()
    const scope = (path: PropertyKey[], entries: z.infer<typeof githubSecret>[] | undefined) => {
      const seen = new Set<string>()
      for (const [i, e] of (entries ?? []).entries()) {
        const name = typeof e === 'string' ? e : e.name
        // GitHub names have no `@`: one that starts with it is a token, and only one exists.
        if (name.startsWith('@') && (typeof e !== 'string' || name !== RELEASE_SECRETS_TOKEN)) {
          issue(
            [...path, i],
            `Unknown token ${name}; the only one is ${RELEASE_SECRETS_TOKEN}, written as a plain name`,
          )
        }
        if (seen.has(name) && !Array.isArray(g)) issue([...path, i], `${name} is listed twice`)
        seen.add(name)
        used.add(name)
        if (typeof e === 'string') continue
        if (Object.hasOwn(bundles, e.name)) issue([...path, i], `${e.name} is a bundle; it takes no \`from\``)
        if (Object.hasOwn(bundles, e.from)) issue([...path, i, 'from'], `${e.from} is a bundle, not a key`)
      }
    }
    scope(Array.isArray(g) ? [] : ['repo'], form.repo)
    for (const [env, entries] of Object.entries(form.environments ?? {}))
      scope(['environments', env], entries)
    const environments = new Set<string>()
    for (const env of Object.keys(form.environments ?? {})) {
      // GitHub compares environment names without case.
      if (environments.has(env.toLowerCase()))
        issue(['environments', env], `${env} is listed twice (names differ only by case)`)
      environments.add(env.toLowerCase())
    }
    for (const name of Object.keys(bundles)) {
      if (!used.has(name))
        issue(['bundles', name], `Bundle ${name} is not listed under repo or an environment`)
    }
  })

export const configSchema = z
  .object({
    name: z.string().min(1),
    gradle: z
      .object({
        root: z.string(),
        /** Tasks `kit init` runs to fetch the wrapper and dependencies (`:shared:dependencies`). */
        init: z.union([z.string(), z.array(z.string())]).optional(),
      })
      .strict()
      .optional(),
    /** JetBrains Kotlin Toolchain (Amper): the dir holding the `kotlin` wrapper and project.yaml. */
    toolchain: z
      .object({
        root: z.string(),
        /** `./kotlin` argument strings `kit init` runs (`show dependencies -m shared`); default `--version`. */
        init: z.union([z.string(), z.array(z.string())]).optional(),
      })
      .strict()
      .optional(),
    versions: z
      .object({
        file: z.string(),
        keys: z.record(z.string(), z.string()),
        /** Bump commit subject; `{changes}` becomes `ios 1.2.0, android 1.2.0`. Default `chore(release): {changes}`. */
        commitMessage: z.string().optional(),
      })
      .strict()
      .refine(
        (v) =>
          v.commitMessage === undefined ||
          (v.commitMessage.includes('{changes}') && !/[\r\n]/.test(v.commitMessage)),
        {
          message:
            "versions.commitMessage needs {changes} (e.g. 'chore(release): {changes} [skip ci]') on one line",
        },
      )
      .optional(),
    env: z
      .object({
        schema: z.string().optional(),
        outputs: z
          .record(
            z.string(),
            z
              .object({
                pick: z.array(z.string()).optional(),
                rename: z.record(z.string(), z.string()).optional(),
                /** Static local-only lines (`ENVIRONMENT: 'dev'`); never pushed. */
                vars: z.record(z.string(), z.string()).optional(),
                /** Write the base64-decoded value of this `.env` key as the file (a binary or JSON secret file). */
                base64: z.string().min(1).optional(),
                /** `properties` (java.util.Properties escapes) or `dotenv`; default by extension (`.properties`). */
                format: z.enum(['dotenv', 'properties']).optional(),
              })
              .strict()
              .superRefine((o, ctx) => {
                if (o.base64 && (o.pick || o.rename || o.vars || o.format))
                  ctx.addIssue({ code: 'custom', message: '`base64` takes no pick, rename, vars or format' })
              }),
          )
          .optional(),
        /** Per Worker target: secret names, or `{ name, optional: true }` for one whose absence is only a warning. */
        workerSecrets: z
          .record(
            z.string(),
            z.array(
              z.union([
                z.string(),
                z.object({ name: z.string().min(1), optional: z.boolean().optional() }).strict(),
              ]),
            ),
          )
          .optional(),
        githubSecrets: githubSecrets.optional(),
      })
      .strict()
      .optional(),
    workspace: workspace.optional(),
    /** Committed generated code: `kit codegen` runs `run`; `--check` (and `kit check` in CI) fails when `outputs` drift from HEAD. */
    codegen: z
      .object({
        run: command,
        /** Repo-relative paths or globs (git pathspecs) of the generated files. */
        outputs: z.array(z.string().min(1)).min(1),
      })
      .strict()
      .optional(),
    /** `kit affected` and `--affected`: changed files to drop before selecting targets. `--staged` is unchanged. */
    affected: z
      .object({
        /** Dirs or globs as in `targets.<name>.paths`, with `!` exclusions. */
        ignore: z.array(z.string().min(1)).default([]),
        /**
         * Workspace packages a target depends on (by name, whatever the version spec, or `link:`, `file:`,
         * relative). `true` (default): a change there also selects the dependents; nothing is selected
         * less than without it. `'claim'`: the packages also count as claimed, so only dependents are
         * selected, not every target. `false`: off.
         */
        dependencies: z.union([z.boolean(), z.literal('claim')]).default(true),
      })
      .strict()
      .optional(),
    targets: z.record(z.string(), target).default({}),
    cloudflare: z
      .object({
        /**
         * Pinned as CLOUDFLARE_ACCOUNT_ID for wrangler. A literal id; `'from-wrangler'` reads a worker
         * target's wrangler config; `'from-env'` reads CLOUDFLARE_ACCOUNT_ID from `.env` and the
         * shell, and commands that reach the account refuse without one id.
         */
        accountId: z.string().optional(),
        d1: z
          .record(
            z.string(),
            z
              .object({
                name: z.string(),
                target: z.string(),
                /** Used when `kit db` gets no --db and several are configured. */
                default: z.boolean().optional(),
                /** SQL file `kit db seed` runs, relative to the repo root. */
                seed: z.string().optional(),
              })
              .strict(),
          )
          .optional(),
      })
      .strict()
      .optional(),
    /**
     * The app `kit app …` builds, installs and launches. Every field falls back to `release.*`
     * (bundleIds[0], project, scheme, packageName, module), so a repo with a release block needs none.
     */
    app: z
      .object({
        ios: z
          .object({
            bundleId: z.string().optional(),
            project: z.string().optional(),
            scheme: z.string().optional(),
            /** Apple team that signs a build for a physical iPhone or iPad; default `release.ios.teamId`. */
            teamId: z.string().optional(),
            /** Kotlin toolchain only: the iOS app module (see `moduleRef`); default the dir holding `project`. */
            module: moduleRef.optional(),
          })
          .strict()
          .optional(),
        android: z
          .object({
            packageName: z.string().optional(),
            /** The app module (see `moduleRef`); default `release.android.module`. */
            module: moduleRef.optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    /** The devices kit boots: `kit device boot`, and every command that boots through it. */
    devices: z
      .object({
        ios: z
          .object({
            /**
             * Simulator name to device type, used when kit creates a missing simulator of that name:
             * `{ 'shots-iphone': 'iPhone 17 Pro Max' }`. The type is a `simctl list devicetypes` name
             * or identifier. A simulator that already exists is used as it is.
             */
            simulators: z.record(z.string(), z.string().min(1)).optional(),
          })
          .strict()
          .optional(),
        android: z
          .object({
            /**
             * AVD name to avdmanager device id (`pixel_9_pro_xl`), used when kit creates a missing AVD
             * of that name. The system image stays the preferred Play image.
             */
            avds: z.record(z.string(), z.string().min(1)).optional(),
            /** Extra arguments for `emulator -avd <avd>` (`['-feature', '-HardwareDecoder']`); `KIT_EMULATOR_ARGS` adds this machine's. */
            emulatorArgs: z.array(z.string().min(1)).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    /** Maestro flows: `kit qa`, `kit shots`, `kit maestro`. */
    maestro: z
      .object({
        /** Dir holding `config.yaml` and the flows, relative to the repo root. */
        dir: z.string(),
        /** Maestro CLI version: `kit doctor` compares it, CI installs it. */
        version: z.string().optional(),
        /** Where Maestro writes its run dirs; default `<dir>/output`. */
        output: z.string().optional(),
        /** Device to boot when none is running: a simulator name or an AVD name. Default: newest, largest. */
        devices: z
          .object({ ios: z.string(), ipad: z.string(), android: z.string() })
          .partial()
          .strict()
          .optional(),
        /**
         * Named runs. `kit qa` runs `qa` (default: tags ['smoke']); `kit shots` runs `shots`
         * (default: tags ['screenshots'], statusBar, screenshots `<dir>/screenshots`) and with
         * `--full` `shots-full`.
         */
        suites: z
          .record(
            z.string(),
            z
              .object({
                /** Another suite whose fields this one starts from. */
                extends: z.string().optional(),
                /** Flow tags run in one Maestro invocation. */
                tags: z.array(z.string()).min(1).optional(),
                /** Tag sets run as separate invocations, in order; replaces `tags`. */
                stages: z.array(z.array(z.string()).min(1)).min(1).optional(),
                /** Fixture loaded before the flows; `false` loads none. */
                fixture: z.union([z.string(), z.literal(false)]).optional(),
                /** Pin the status bar to 9:41 first. */
                statusBar: z.boolean().optional(),
                /** Dir the `takeScreenshot` PNGs are copied to, under `<target>/`. */
                screenshots: z.string().optional(),
                /** Extra `-e KEY=VALUE` for the flows; PLATFORM is always set. */
                env: z.record(z.string(), z.string()).optional(),
                /**
                 * The simulator or AVD this suite runs on, booted when it is not running: beats
                 * `maestro.devices.<target>`, and `--device` beats it.
                 */
                device: z.string().min(1).optional(),
                /**
                 * Android: fold or unfold a foldable emulator before the app is installed
                 * (`adb emu fold|unfold`). A physical device is left as it is, with a warning.
                 */
                posture: z.enum(['folded', 'unfolded']).optional(),
                /**
                 * Android: turn the display before the install, by the emulator's sensor (`adb emu
                 * rotate`), which a large screen obeys where Maestro's `setOrientation` is ignored. A
                 * physical device is left as it is, with a warning.
                 */
                orientation: z.enum(['portrait', 'landscape']).optional(),
              })
              .strict(),
          )
          .optional(),
      })
      .strict()
      .optional(),
    /** Store screenshots: `kit shots export` renders the raw shots into the store listing dirs. */
    shots: z
      .object({
        /**
         * The saved project JSON (slides, text, frames), relative to the repo root. Optional with
         * `pages` or `slides`; not allowed beside `slides`.
         */
        project: z.string().optional(),
        /**
         * HTML slides: `kit shots export` renders each one for every exported set and locale, in this
         * order, instead of the slides of `project`. See docs/shots.md for what kit tells the page.
         */
        slides: z
          .array(
            z
              .object({
                /** Names the slide in messages and in the exported file (`NN_<set>_<name>.png`). */
                name: z
                  .string()
                  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Use letters, digits, ".", "_" and "-"'),
                /** The HTML file, relative to the repo root, not under a dot dir; served like a `pages` file. */
                file: z.string().min(1),
                /**
                 * The raw shot the slide shows: `<raw>/<target>/<locale>/<shot>` when that exists, else
                 * `<raw>/<target>/<shot>`; `.png` is added to a name without an extension. A slide
                 * without one shows no screenshot.
                 */
                shot: z
                  .string()
                  .regex(/^[^/\\]+$/, 'A file name in the raw dir, not a path')
                  .refine((v) => !v.startsWith('.'), 'Cannot start with "."')
                  .optional(),
                /** Colour the PNG is flattened onto where the page is transparent; default `#ffffff`. */
                background: z
                  .string()
                  .regex(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i, 'Expected #rgb or #rrggbb')
                  .optional(),
              })
              .strict(),
          )
          .min(1)
          .optional(),
        /**
         * Play's foldable screenshots: HTML slides like `slides`, each drawn at one aspect ratio and
         * written to `<locale>/images/foldableScreenshots/`. The Play API takes no foldable images, so
         * they are uploaded by hand. 3 to 8 slides, at least one each of 1:1, 4:3 and 10:16.
         */
        foldable: z
          .object({
            slides: z
              .array(
                z
                  .object({
                    name: z
                      .string()
                      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Use letters, digits, ".", "_" and "-"'),
                    file: z.string().min(1),
                    /** As `slides[].shot`, looked up under `<raw>/android/`. */
                    shot: z
                      .string()
                      .regex(/^[^/\\]+$/, 'A file name in the raw dir, not a path')
                      .refine((v) => !v.startsWith('.'), 'Cannot start with "."')
                      .optional(),
                    /** Width to height; Play takes these seven for foldables. */
                    aspect: z.enum(FOLD_ASPECTS),
                    background: z
                      .string()
                      .regex(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i, 'Expected #rgb or #rrggbb')
                      .optional(),
                  })
                  .strict(),
              )
              .min(PLAY_FOLD_MIN, `Play takes ${PLAY_FOLD_MIN} to ${PLAY_FOLD_MAX} foldable screenshots`)
              .max(PLAY_FOLD_MAX, `Play takes ${PLAY_FOLD_MIN} to ${PLAY_FOLD_MAX} foldable screenshots`),
          })
          .strict()
          .optional(),
        /**
         * The suites `kit shots <target>` runs, in order, when neither `--suite` nor `--full` is
         * given; default `['shots']`. The app is built once, for the first.
         */
        suites: z.array(z.string().min(1)).min(1).optional(),
        /** Dir holding the raw shots, `<raw>/<target>/…`; default the `shots` suite's screenshots dir. */
        raw: z.string().optional(),
        /** Font files the slides name, loaded before the first draw. */
        fonts: z
          .array(
            z
              .object({
                family: z.string(),
                /** woff2 or ttf, relative to the repo root. */
                file: z.string(),
                /** A CSS weight or range (`'400 800'`). */
                weight: z
                  .string()
                  .regex(/^[\w .%-]+$/, 'Expected a CSS weight like 400 or "400 800"')
                  .optional(),
              })
              .strict(),
          )
          .optional(),
        /** The lockup drawn on a slide that has `showMascot`. */
        brand: z
          .object({
            /** svg or png, relative to the repo root. */
            mark: z.string(),
            /** The word drawn beside the mark. */
            wordmark: z.string().optional(),
            color: z.string().optional(),
            /** Font family of the wordmark. */
            font: z.string().optional(),
          })
          .strict()
          .optional(),
        /**
         * Style presets the editor offers beside its built-in ones: name, then the rules, the same
         * strict shape as the project's `style`. A preset named like a built-in one replaces it.
         */
        presets: z.record(z.string().min(1), styleRules).optional(),
        /** Colours the editor shows as swatches beside every colour control: hex colours, or name to colour. */
        palette: z.union([z.array(hexColor), z.record(z.string().min(1), hexColor)]).optional(),
        /**
         * HTML artwork pages (the App Store product page header, search results artwork): `kit shots
         * pages` renders each to a PNG with headless Chrome, flattened to no alpha.
         */
        pages: z
          .array(
            z
              .object({
                /** Names the page on the command line and in the default file name. */
                name: z
                  .string()
                  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Use letters, digits, ".", "_" and "-"'),
                /**
                 * The HTML file, relative to the repo root, not under a dot dir. The repo root is served to
                 * Chrome while it renders, so relative assets (`../brand/logo.svg`) load, and the page can
                 * read any non-dot file under the repo.
                 */
                file: z.string().min(1),
                /** The PNG's size in pixels; the page is laid out at width/scale by height/scale. */
                width: z.number().int().positive(),
                height: z.number().int().positive(),
                /**
                 * Device scale factor; default 2. Width and height must be multiples of it, and
                 * width / scale at least 500: headless Chrome makes no narrower window.
                 */
                scale: z.number().int().min(1).max(4).optional(),
                /** Colour the PNG is flattened onto where the page is transparent; default `#ffffff`. */
                background: z
                  .string()
                  .regex(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i, 'Expected #rgb or #rrggbb')
                  .optional(),
                /**
                 * Render at width x height, then box-filter down by this integer (2 to 4): the PNG is
                 * width / downscale by height / downscale, so both must divide evenly. The default file
                 * name uses that output size.
                 */
                downscale: z.number().int().min(2).max(4).optional(),
                /** The PNG, relative to the repo root; default `build/shots-pages/<name>-<w>x<h>.png`. */
                out: z.string().min(1).optional(),
              })
              .strict(),
          )
          .optional(),
        /** The size each target is exported at; default iphone-6.9, ipad-13, phone. */
        sets: z
          .object({
            ios: z.enum(['iphone-6.9', 'iphone-6.5', 'iphone-6.3']),
            ipad: z.enum(['ipad-13']),
            android: z.enum(['phone']),
          })
          .partial()
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    /** App state replayed onto a device (`kit fixture load`) or captured from it (`kit fixture dump`). */
    fixtures: z
      .object({
        /** Dir holding one sub-dir per fixture, relative to the repo root. */
        dir: z.string(),
        /** What travels. `from` is a file or a dir (trailing `/`) inside the fixture. */
        files: z
          .array(
            z
              .object({
                from: z.string(),
                /** Destination dir inside the simulator's data container (`Documents/databases/`). */
                ios: z.string().optional(),
                /** Destination dir inside the app's data dir (`databases/`). */
                android: z.string().optional(),
                /** A SQLite database: its WAL is checkpointed on dump. */
                sqlite: z.boolean().optional(),
              })
              .strict(),
          )
          .min(1),
        /** Dirs removed after a load, relative to the container / data dir (caches keyed on paths). */
        clear: z
          .object({ ios: z.array(z.string()), android: z.array(z.string()) })
          .partial()
          .strict()
          .optional(),
        /** Script run on the staged copy before it is pushed (date rebase); cwd is the staged fixture. */
        prepare: z.string().optional(),
      })
      .strict()
      .optional(),
    release: z
      .object({
        branches: z.array(z.string()).optional(),
        /** Dir holding the app's one-line `fastlane/Fastfile`; default gradle.root or toolchain.root, then the repo root. */
        fastlaneDir: z.string().optional(),
        notes: z.object({ maxLength: z.number().int().positive().optional() }).strict().optional(),
        preflight: z.array(z.string()).optional(),
        /**
         * Public values the app is built with, by environment variable (`.env`, or the job env on CI).
         * Checked before `kit release` and `kit build --release` / `--apk` build; never printed.
         */
        buildValues: z
          .record(
            z.string(),
            z
              .object({
                /** The platforms whose release needs it; default both. */
                platforms: z
                  .array(z.enum(['ios', 'android']))
                  .min(1)
                  .optional(),
                /** May be unset or blank. A value that is set must still match. */
                optional: z.boolean().optional(),
                /** Regex source tested on the trimmed value (not anchored). */
                match: z
                  .string()
                  .min(1)
                  .refine(compiles, 'Expected a valid regular expression source')
                  .optional(),
                /** Shown with a problem: where the value comes from, or the doc that says. */
                hint: z.string().min(1).optional(),
                /** The Kotlin constant's name with `buildConstants`; default the variable's name. */
                constant: z.string().regex(KOTLIN_NAME, 'Expected a Kotlin identifier').optional(),
              })
              .strict(),
          )
          .optional(),
        /**
         * Generate `buildValues` as Kotlin constants inside the build: `BuildValues`, and
         * `AndroidBuildValues` / `IosBuildValues` for a value with one platform.
         */
        buildConstants: z
          .object({
            /** The package of the generated objects. */
            package: z
              .string()
              .regex(/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/, 'Expected a Kotlin package (com.example.app)'),
            /** Generate them `public` instead of `internal`. */
            publicApi: z.boolean().optional(),
          })
          .strict()
          .optional(),
        /** kit commands (`env sync app-env.properties`) run before a mobile release builds; their files must be gitignored. */
        before: z
          .array(
            z.string().refine((e) => !/["'`]/.test(e) && !/^\s*kit\s/.test(e), {
              message:
                'release.before entries are kit commands without the `kit` prefix, split on spaces: no quotes (`env sync app-env.properties`)',
            }),
          )
          .optional(),
        ios: z
          .object({
            bundleIds: z.array(z.string()).min(1),
            project: z.string(),
            scheme: z.string(),
            output: z.string(),
            teamId: z.string().optional(),
            /** xcconfig holding MARKETING_VERSION: `kit version bump` keeps it equal to the TOML. */
            xcconfig: z.string().optional(),
            /**
             * SwiftPM linkage package preflight (KMP, needs `gradle.root`). On by default when
             * `KotlinMultiplatformLinkedPackage` sits beside `project`; false turns it off; an object
             * overrides the package `dir` (repo-relative) or Gradle `task`.
             */
            swiftpmLinkage: z
              .union([
                z.boolean(),
                z.object({ dir: z.string().optional(), task: z.string().optional() }).strict(),
              ])
              .optional(),
            testflightGroups: z.object({ alpha: z.string(), beta: z.string() }).partial().optional(),
            /** `prod`: release the approved version as a 7-day phased release. Default true; false reaches every user at once. */
            phasedRelease: z.boolean().optional(),
            sentry: z.object({ org: z.string(), project: z.string() }).strict().optional(),
            /** Store listing dir (deliver layout), relative to the repo root; screenshots sit in `screenshots/` next to it. */
            metadata: z.string().optional(),
          })
          .strict()
          .optional(),
        android: z
          .object({
            packageName: z.string(),
            /** The app module: where it is, and optionally what the build tool calls it (see `moduleRef`). */
            module: moduleRef,
            prodRollout: z.number().gt(0).lte(1).optional(),
            gates: z
              .array(
                z.object({
                  /** Gradle task, or `./kotlin` arguments with a toolchain (`test -m shared`). */
                  task: z.string(),
                  tracks: z.array(z.enum(tracks)),
                }),
              )
              .optional(),
            /** Store listing dir (supply layout: `<locale>/title.txt`, `<locale>/images/`), relative to the repo root. */
            metadata: z.string().optional(),
            /**
             * File-name template for the copy `kit build --release` / `--apk` leaves beside Gradle's
             * fixed-name artifact: `{name}` (config name), `{version}` (versions.keys.android), `{ext}`
             * (appended when absent), e.g. `{name}-{version}`.
             */
            artifact: z.string().min(1).optional(),
            /**
             * Upload the R8 mapping to Sentry after a release. Toolchain builds only: a Gradle build
             * uploads it with Sentry's Gradle plugin.
             */
            sentry: z
              .object({
                org: z.string(),
                project: z.string(),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
        services: z
          .record(
            z.string(),
            z.object({ versionKey: z.string(), build: z.string().optional(), deploy: z.string() }).strict(),
          )
          .optional(),
      })
      .strict()
      .optional(),
    /**
     * In-app products as code (`kit iap`): the product file is the source of truth for App Store
     * Connect, Google Play and RevenueCat. A store takes part only when its key is present.
     */
    iap: z
      .object({
        /** The product file (JSON), repo-relative. */
        products: z.string().min(1),
        apple: z
          .object({
            /** Default `release.ios.bundleIds[0]`. */
            bundleId: z.string().min(1).optional(),
            /** Family Sharing for non-consumables that do not set `apple.familySharable`. */
            familySharing: z.boolean().default(false),
          })
          .strict()
          .optional(),
        play: z
          .object({
            /** Default `release.android.packageName`. */
            packageName: z.string().min(1).optional(),
          })
          .strict()
          .optional(),
        revenuecat: z
          .object({
            projectId: z.string().min(1),
            /** Env var holding the project's v2 secret key. */
            apiKeyEnv: z.string().min(1).default('REVENUECAT_API_KEY'),
            /** Also manage the project's RevenueCat Test Store products (opt-in; the API sets no price). */
            testStore: z.boolean().default(false),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    for (const [name, t] of Object.entries(c.targets ?? {})) {
      const root = posix.normalize(t.dir || '.') === '.'
      const claimsNothing = root && !(t.paths ?? []).some((p) => !p.startsWith('!'))
      if (t.affected?.unclaimed === false && claimsNothing) {
        ctx.addIssue({
          code: 'custom',
          path: ['targets', name, 'affected', 'unclaimed'],
          message: `A target at the repo root claims no file without a positive paths entry: add paths, or drop affected.unclaimed: false`,
        })
      }
    }
    if (c.release?.buildConstants) {
      const values = Object.entries(c.release.buildValues ?? {})
      if (!values.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['release', 'buildConstants'],
          message: 'Nothing to generate: declare the values in release.buildValues',
        })
      }
      const taken = new Map<string, string>()
      for (const [key, v] of values) {
        const platforms = new Set(v.platforms)
        const name = v.constant ?? key
        const id = `${platforms.size === 1 ? [...platforms][0] : 'common'}.${name}`
        const other = taken.get(id)
        taken.set(id, key)
        const message = !KOTLIN_NAME.test(key)
          ? 'Not an environment variable name a Kotlin constant can come from'
          : other
            ? `The constant ${name} is already ${other}'s: set another \`constant\``
            : undefined
        if (message) ctx.addIssue({ code: 'custom', path: ['release', 'buildValues', key], message })
      }
    }
    const g = c.env?.githubSecrets
    const listed = !g
      ? []
      : Array.isArray(g)
        ? g
        : [...(g.repo ?? []), ...Object.values(g.environments ?? {}).flat()]
    // Without a platform the token would stand for nothing, and a push would quietly send less.
    if (listed.includes(RELEASE_SECRETS_TOKEN) && !c.release?.ios && !c.release?.android) {
      ctx.addIssue({
        code: 'custom',
        path: ['env', 'githubSecrets'],
        message: `${RELEASE_SECRETS_TOKEN} needs release.ios or release.android: it stands for their release secrets`,
      })
    }
    if (c.iap?.apple && !c.iap.apple.bundleId && !c.release?.ios) {
      ctx.addIssue({
        code: 'custom',
        path: ['iap', 'apple', 'bundleId'],
        message: 'Set iap.apple.bundleId or release.ios (its bundleIds[0] is the default)',
      })
    }
    if (c.iap?.play && !c.iap.play.packageName && !c.release?.android) {
      ctx.addIssue({
        code: 'custom',
        path: ['iap', 'play', 'packageName'],
        message: 'Set iap.play.packageName or release.android (its packageName is the default)',
      })
    }
    if (c.gradle && c.toolchain) {
      ctx.addIssue({
        code: 'custom',
        path: ['toolchain'],
        message: 'Set gradle or toolchain, not both: kit builds Android with one of them',
      })
    }
    for (const [name, d] of Object.entries(c.cloudflare?.d1 ?? {})) {
      if (!c.targets[d.target]) {
        ctx.addIssue({
          code: 'custom',
          path: ['cloudflare', 'd1', name, 'target'],
          message: `Unknown target "${d.target}"`,
        })
      }
    }
    const defaults = Object.entries(c.cloudflare?.d1 ?? {}).filter(([, d]) => d.default)
    if (defaults.length > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['cloudflare', 'd1'],
        message: `Only one database can be the default (${defaults.map(([k]) => k).join(', ')})`,
      })
    }
    for (const [name, suite] of Object.entries(c.maestro?.suites ?? {})) {
      if (
        suite.extends !== undefined &&
        !c.maestro?.suites?.[suite.extends] &&
        !(suite.extends in DEFAULT_SUITES)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['maestro', 'suites', name, 'extends'],
          message: `Unknown suite "${suite.extends}"`,
        })
      }
    }
    if (c.shots && c.shots.project === undefined && !c.shots.pages?.length && !c.shots.slides?.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['shots'],
        message:
          'Set shots.project (for export and studio), shots.slides (HTML slides for export) or shots.pages (for kit shots pages)',
      })
    }
    if (c.shots?.project !== undefined && c.shots.slides !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['shots', 'slides'],
        message:
          'shots.project and shots.slides are both set: kit shots export renders one or the other, so remove one',
      })
    }
    const slideNames = new Set<string>()
    for (const [i, slide] of (c.shots?.slides ?? []).entries()) {
      if (slideNames.has(slide.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['shots', 'slides', i, 'name'],
          message: `Duplicate slide "${slide.name}"`,
        })
      }
      slideNames.add(slide.name)
    }
    const foldNames = new Set<string>()
    for (const [i, slide] of (c.shots?.foldable?.slides ?? []).entries()) {
      if (foldNames.has(slide.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['shots', 'foldable', 'slides', i, 'name'],
          message: `Duplicate slide "${slide.name}"`,
        })
      }
      foldNames.add(slide.name)
    }
    if (c.shots?.foldable) {
      const aspects = new Set(c.shots.foldable.slides.map((s) => s.aspect))
      const absent = PLAY_FOLD_REQUIRED.filter((a) => !aspects.has(a))
      if (absent.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['shots', 'foldable', 'slides'],
          message: `Play wants at least one foldable screenshot at each of ${PLAY_FOLD_REQUIRED.join(', ')}; none is ${absent.join(', ')}`,
        })
      }
    }
    for (const [i, name] of (c.shots?.suites ?? []).entries()) {
      if (!c.maestro) {
        ctx.addIssue({
          code: 'custom',
          path: ['shots', 'suites'],
          message: 'shots.suites names maestro suites, and there is no maestro block',
        })
        break
      }
      if (!c.maestro.suites?.[name] && !(name in DEFAULT_SUITES)) {
        ctx.addIssue({
          code: 'custom',
          path: ['shots', 'suites', i],
          message: `Unknown suite "${name}"`,
        })
      }
    }
    const seen = new Set<string>()
    for (const [i, page] of (c.shots?.pages ?? []).entries()) {
      if (seen.has(page.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['shots', 'pages', i, 'name'],
          message: `Duplicate page "${page.name}"`,
        })
      }
      seen.add(page.name)
      const down = page.downscale
      if (down) {
        for (const key of ['width', 'height'] as const) {
          if (page[key] % down !== 0) {
            ctx.addIssue({
              code: 'custom',
              path: ['shots', 'pages', i, 'downscale'],
              message: `${key} ${page[key]} is not a multiple of the downscale ${down}`,
            })
          }
        }
      }
      const scale = page.scale ?? 2
      const narrow = narrowViewport(`page ${page.name}`, page.width, page.height, scale)
      if (narrow !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['shots', 'pages', i, 'scale'], message: narrow })
      }
      for (const key of ['width', 'height'] as const) {
        if (page[key] % scale !== 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['shots', 'pages', i, key],
            message: `${key} ${page[key]} is not a multiple of the scale ${scale}`,
          })
        }
      }
    }
    const needsRaw = c.shots?.project !== undefined || c.shots?.slides?.some((s) => s.shot !== undefined)
    if (needsRaw && c.shots?.raw === undefined && !c.maestro) {
      ctx.addIssue({
        code: 'custom',
        path: ['shots', 'raw'],
        message: 'Set shots.raw: without a maestro block there is no shots suite to take the raw dir from',
      })
    }
    if (c.targets.workspace) {
      ctx.addIssue({ code: 'custom', path: ['targets', 'workspace'], message: '"workspace" is reserved' })
    }
    for (const name of Object.keys(c.release?.services ?? {})) {
      if ((RESERVED_SERVICE_NAMES as readonly string[]).includes(name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['release', 'services', name],
          message: `"${name}" is a kit release command; rename the service`,
        })
      }
    }
  })

export type KitConfigInput = z.input<typeof configSchema>
export type KitConfig = z.output<typeof configSchema>
