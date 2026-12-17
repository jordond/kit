# Declined requests

Requests filed against kit that it will not take, each with the reason and what a repo does instead.
`kit agents upgrade` hands this list to the agent, so a gap on it is not reported again unless
the repo has evidence the reason no longer holds.

- **Compose compiler stability reports** (`kit build --compose-reports`). The Kotlin toolchain has no
  setting for them, so kit could only patch `module.yaml` the way a repo command already can. Keep
  it as a repo command.
- **Stopping Gradle daemons after a build.** Daemons are the Kotlin toolchain's and Gradle's to
  manage, and killing them by name is unsafe on a developer's machine, where kit cannot tell which
  daemons it started. In CI, stop them in a workflow step (`pkill -f GradleDaemon || true`) or use
  the toolchain's own setting.
- **A JVM heap setting for iOS builds.** The heap a link needs is the app's: set it in the repo's
  xcconfig, or in a CI-only xcconfig through `XCODE_XCCONFIG_FILE`.
- **Palette (8-bit) PNGs from `kit shots pages`.** That is a file-size optimisation, and kit does
  not ship an image quantiser. Run an optimiser (pngquant, oxipng, ImageMagick) on the output in a
  repo command.
- **A warn-only release gate.** `release.android.gates` fail the release by design. A check that
  should only warn belongs in a workflow step with `continue-on-error: true`.
- **A default `dev` module for Kotlin targets.** Set the target's `dev` command
  (`dev: './kotlin run -m desktop'`).
- **Per-target codegen.** `workspace.prepare` runs before lint, typecheck, test and build, and
  `codegen` covers generated files that are checked in.
- **Gradle parallelism or memory settings for CI** (`org.gradle.workers.max`, heap). They depend on
  the app and the runner: set them in `gradle.properties`, or in the workflow's `GRADLE_OPTS`.
- **Tasks the default `test` leaves out** (Kotlin/Native simulator tests, release unit tests). The
  default runs host tests only; a target that wants more lists its tasks in `test`, which is what
  the setting is for.
- **A CI-only subset of a target's verbs.** Run the subset with the flags that exist
  (`kit test client -p android` runs `testAndroidHostTest` whatever `test` lists), or name the tasks
  with `kit gradle <tasks>`.
- **R2 bucket lifecycle rules in config.** kit manages D1 because migrations and seeds run with
  the app; bucket rules are set once and wrangler applies them from a file
  (`wrangler r2 bucket lifecycle set <bucket> --file rules.json`). Keep that in a repo command.
- **Custom pull request comments for previews** (screenshots, tables). `kit deploy --preview
  --comment` posts the URL and version; a richer comment, and one for a failed run, belongs to the
  workflow (a sticky-comment action, or `gh pr comment`), with the URL from `--json`.
- **Build options for a kind's default command** (`--outdir` on a Worker's `wrangler deploy --dry-run`,
  a narrower Gradle task). A target's `build` value is that option: set it to the command you want
  (`build: 'bunx wrangler deploy --dry-run --outdir=dist'`). An override that differs from the default
  on purpose is the setting working, not a gap.
- **Configurable BuildInfo constant names.** `VERSION_NAME`, `VERSION_CODE`, `IS_INTERNAL` and
  `GIT_SHA` are fixed so every app, and kit's docs, name them the same way. The package, the class
  and its visibility are settable (`buildInfo { packageName; className; publicApi }`): rename the
  call sites (`Version.NAME` to `VERSION_NAME`), or keep a small object in the app that maps the old
  names to the generated ones. An app's own values are another matter: `release.buildConstants` generates
  them into their own objects.
- **apt packages in the setup action.** Which packages, and what keys their cache, are the repo's.
  Keep an `apt-get install` step in the workflow after the setup action.
- **Playwright browsers in the setup action.** The browsers and their cache key follow the repo's
  Playwright version. Keep `bunx playwright install --with-deps` (and its cache) as a workflow step.
- **A generated session-start script for remote agent containers.** The script runs before kit is
  installed, and most of it belongs to the container and the app. Write the repo's own
  `.claude/hooks/session-start.sh`: install the pinned bun, run the install, set up the Android SDK
  when there is a `gradle` target, end with `kit doctor`, and gate it on `CLAUDE_CODE_REMOTE`.
- **A `githubSecrets` entry that push skips** (`push: false`). A secret whose CI value differs from
  the local one takes it from its own `.env` key: `{ name: 'MATCH_GIT_URL', from: 'MATCH_GIT_URL_CI' }`.
  `kit env push` and `kit release setup` then send `MATCH_GIT_URL_CI` under that name and never
  overwrite it with `MATCH_GIT_URL`.
- **Deriving `env.workerSecrets`** (from `env.outputs` or the schema). The list says which keys leave
  the machine for a deployed Worker, and it is written out on purpose: a derived list would push a
  local-only key the day one is added to an output. Keep the names in one `const` and spread it into
  `env.outputs` and `env.workerSecrets`.
- **An R2 object helper.** `d1Query`, `kvGet` and `kvPut` exist because wrangler's output for them
  needs parsing; an R2 object is a file in and a file out. Run
  `wrangler r2 object get|put <bucket>/<key> --file <path>` with `run` or `runCapture` in a command
  marked `remote`, which carries the pinned account (`env: childEnv()` for a raw `Bun.spawn`), and
  read the bucket name with `readWranglerConfig(dir)`.
- **A second path to an overridden built-in.** An override reaches the built-in it replaces with
  `ctx.builtin('<path>')`: a repo `config.ts` with `override: true` calls `await ctx.builtin('config')`
  for the subcommands it does not handle. A second command name for the same built-in would be one
  more name to reserve.
- **App Review screenshots from `kit iap`.** The screen, the sign-in state and the env it needs are
  the app's. A Maestro suite takes them: a suite that extends the screenshots suite
  (`'shots-iap': { extends: 'shots', tags: ['iap'], screenshots: 'brand/iap' }`) with each
  `takeScreenshot` named after its product id, run with `kit shots ios --suite shots-iap`. Set
  `apple.reviewScreenshot` to the file; `kit iap check` verifies it.
- **Deploying a service to every wrangler env** (`--deploy-all`). Each environment is its own
  deploy, with its own failure and rollback, and a run that stops halfway leaves them on different
  versions with one exit code. Run `kit deploy <target> --env <name>` once per env: a workflow
  matrix over the target's `envs`, or a repo command that loops with `kitArgv('deploy', …)`.
- **Ignoring lines in the codegen drift check.** A check that skips lines passes on files that
  differ. The `(hash: …)` in a `wrangler types` header is a hash of the generated types, so there is
  nothing to ignore: make the output the same on every machine by declaring `secrets.required` in
  the wrangler config or passing `--env-file <committed file>` in `codegen.run`.
- **Keeping a target out of bare `kit dev`.** Bare `kit dev` runs every target with a dev command;
  a subset is the targets named. Run `kit dev api site` (a package script can hold the line), or set
  `dev: false` on a target that should have no dev server at all.
- **App icon generation** (`kit icons`). The launcher icon sets are made by Xcode and Android Studio
  from one source image, and kit ships no image resizer beyond `downscale`. A store icon is a page
  in `shots.pages[]`, rendered at `width: 2048, height: 2048, downscale: 2` (laid out at 1024 CSS px
  by the default `scale: 2`) for 1024, or at `width: 2048, height: 2048, downscale: 4, scale: 4`
  (laid out at 512 CSS px, above Chrome's 500 minimum) for 512.
- **Reading app files through `adb root`** (`readAppFile` on a build that is not debuggable). `adb root`
  restarts adbd, can change an emulator's serial under the caller, and does not exist on a Play
  image, which is what kit creates. `readAppFile` reads through `run-as`: seed and read back on a
  debug build (`kit app install android`), or keep a raw `adb root` and `adb shell cat` in the repo
  command for an emulator the repo knows is rooted.
- **A `d1 info` helper.** `wrangler d1 info <name> --json` prints one JSON object, so there is nothing
  for kit to parse around. Run it with `runCapture` in a command marked `remote`, which carries the
  pinned account, from the target's dir, with the name from `ctx.config.cloudflare.d1`.
- **`KIT_DEV` for a repo's own type check of `.kit/`.** A root `tsc`, `vp check` or `workspace.lint`
  that includes `.kit/` resolves `@jordond/kit` to the installed release, so a command that uses an
  unreleased export fails there (TS2305). Only the built-in `kit` target (`kit check kit`) follows
  `KIT_DEV`: leave `.kit/` out of the root check and name `kit` in CI (`kit check api web kit`).
- **A release web build for Kotlin/Wasm targets** (content-hashed `.wasm` and `.mjs`, the `name`
  section stripped, one static import map). Each step answers to where the app is served: the
  per-file size cap is the host's (25 MiB on Workers Static Assets), and the import map and its CSP
  hash go into the site's own page and headers. The Kotlin toolchain owns the Wasm output, and kit
  would be rewriting files it does not produce. Keep it as a repo command that runs after the
  toolchain's release Wasm task.
