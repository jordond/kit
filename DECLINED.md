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
