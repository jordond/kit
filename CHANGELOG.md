# Changelog

## 0.29.0 (2026-12-17)

### Features

- **release:** `release.buildValues` declares the public values an app is built with (a store key, an API URL) by environment variable: `ANDROID_STORE_KEY: { platforms: ['android'], match: '^goog_.+', hint: 'docs/store-key.md' }`, with `optional: true` for one that may be unset. `kit release ios|android|mobile`, `kit build --release` and `kit build --apk` check them before anything is built, on `gradle` and `kotlin` targets, and list every problem at once by key: exit 3 when a value is missing, 4 when values are only invalid. Values are never printed, and are masked in the release build's output. `--skip build-values` skips the check on `kit release`; `kit build … --dry-run` only warns; debug builds, `kit test` and `kit check` do not check. A key `env.schema` declares must also pass its rule there, and `kit doctor` warns (`build-values`). A `release.preflight` module that only checked such values can go. Builds started outside `kit release` and `kit build` (an Xcode archive, `./gradlew`, `./kotlin package`) are not checked. See [Releases](docs/releases.md#build-values).
- **release:** `release.buildConstants: { package: 'com.example.app' }` generates `release.buildValues` as Kotlin constants inside the build, on Gradle (`dev.jordond.kit.release` on the KMP module) and the Kotlin toolchain (a plugin in kit's package, loaded from `node_modules`): `BuildValues` for shared code, `AndroidBuildValues` and `IosBuildValues` for values with one platform, with `constant` to rename one. `kit release build-values` writes the names and rules, never values, to `.kit/build-values.properties`: commit it. The build reads values from its environment, then `.env`, so builds from Android Studio and Xcode have them. An Xcode archive, and an Android release on Gradle, now fail on a missing or invalid value even when started without kit. `kit doctor` warns (`build-constants`) about an outdated file or missing toolchain wiring. A hand-written generator plugin, `resValue` or store key check that did the same can go. See [Constants from build values](docs/releases.md#constants-from-build-values).

### Fixes

- **release:** an artifact path or build number a fastlane lane reports is read before secrets are masked, so a masked value that is part of a path no longer corrupts it.

## 0.28.0 (2026-12-16)

### Features

- **preview:** `kit preview <gradle or kotlin target>` renders the app's Compose `@Preview` functions to PNG files with no emulator or phone, through the Android CLI (`android preview`, 1.1.17205650 or newer). Name a file, part of a preview's name, or `--changed` for the files the branch changed; `--list` prints the names. `--tree` adds each screen as text, with the dp position and source line of every element. `--compare <dir>` reports only the images that differ from an earlier `--out <dir>`, leaving out those that never draw the same twice. Gradle apps need no build change: kit adds `ui-tooling` for the run. A preview that throws fails the command. Web targets are unchanged. See [Compose previews](docs/compose-previews.md).
- **agents:** the guide tells an agent to check a UI change with `kit preview` before an emulator, in a repo with an app target and an Android app module. Run `kit agents sync` to update the block.

## 0.27.3 (2026-12-13)

### Features

- **release:** `--yes-prod` answers the typed `prod` confirmation for that run, with or without a terminal, so a script or agent can release to production. It covers `kit release` to the `prod` track, `kit release promote --to prod`, the widening `kit release rollout` actions and `kit iap sync --replace-screenshots`. `--yes` still does not skip it, and it is a flag only: no env var or config turns it on. See [Releases](docs/releases.md).

## 0.27.2 (2026-12-09)

### Fixes

- **iap:** `kit iap sync` edits App Store in-app purchases that are staged in the app's draft review submission (selected on the version page, not yet submitted), where a localization change failed with `409 STATE_ERROR.ALREADY_EXISTS` and `--replace-screenshots` skipped the product as in review. kit takes the product's item out of the draft submission, waits for its version to read `PREPARE_FOR_SUBMISSION`, edits the existing version (no new one), and puts the item back, also when the edit fails. A product it cannot put back is named, with its App Store Connect id, as left out of the draft submission: select it again on the app version page. The plan says `localization en-US (unstage, edit, restage)`, `--dry-run` lists the products it would take out, and the confirmation says they leave the draft submission for the length of the edit. `status` shows such a product as staged for review with the next app version. A product in a submitted submission, `WAITING_FOR_REVIEW` or `IN_REVIEW` is still left alone; a localization change for it is now a note instead of a failed request, and the skip reason says "in review" only when the submission was submitted. Subscriptions are not unstaged: it was not verified that App Store Connect stages them the same way. See [In-app purchases](docs/iap.md#products-staged-for-review).

## 0.27.1 (2026-12-09)

### Features

- **app:** `kit app install|run ios --device <physical iPhone or iPad>` builds a signed device app and installs it with `devicectl`, where it used to need `--file`. The device is a UDID, CoreDevice id, serial or name as `xcrun devicectl list devices` shows it. xcodebuild builds for `platform=iOS,id=<udid>` with `-allowProvisioningUpdates` (an Apple account signed in to Xcode), and with `DEVELOPMENT_TEAM` from the new `app.ios.teamId`, falling back to `release.ios.teamId`; the Kotlin toolchain builds `-p iosArm64`. `kit app build ios --physical` builds for any device. See [Devices](docs/devices.md).

### Fixes

- **devices:** adb, emulator and other SDK tools are looked up on the PATH as it is when kit runs them, not as it was when kit started, so a PATH changed in-process finds its own copy before the SDK's.

## 0.27.0 (2026-12-08)

### Breaking

- **commands:** a repo command fails to load, exit 2, naming the file, when it declares `help` or `version` (a flag or a positional), declares a global flag (`--json`, `--dry-run`, `--yes`, `--verbose`, `--quiet`, `--bail`) with another type or another `short`, or gives another flag a reserved short (`-h`, `-V`, `-n`, `-y`, `-v`, `-q`). kit parses these for every command, so such a flag never reached the command. Rename it. Redeclaring a global flag with its own type and no other short still loads, and a `passthrough` command is not checked. A file that does not load (a reserved flag, a syntax error) no longer stops `kit --help`, an unknown command or `kit completion`: it is listed as broken and named on stderr with the reason, and only running it fails. See [Repo commands](docs/commands.md).
- **env:** an `env.outputs` path ending `.properties` is written as `java.util.Properties` (no quotes, `\\`, `\n`, `\uXXXX` outside printable ASCII) instead of `.dev.vars` lines. An existing `*.properties` output is re-rendered on upgrade: `kit env check` fails until `kit env sync` is run. `format: 'dotenv'` on the output keeps the old bytes, and `format: 'properties'` applies the format to any path. See [Environment](docs/env.md#files-from-a-value).
- **commands:** an undeclared flag is a usage error (exit 2) for built-ins and repo commands, naming the flag and suggesting a declared one within two edits (`Unknown flag --remot. Did you mean --remote?`). Before, `kit rc history --remot` ignored it and read the local store. `kit <group> --bogus` fails the same way. Tokens after `--` and `passthrough` commands are unchanged. Declare the flag, or pass it after `--`. See [Repo commands](docs/commands.md).
- **commands:** a command that declares a positional (and none with `multiple: true`) rejects extra positional tokens with exit 2, naming the first extra one. A command that declares no positional keeps free-form `ctx.positionals`. Mark a positional `multiple: true` when the command takes a list.

### Features

- **distribute:** `mobile-distribute.yml` takes `platform: mobile`, which runs `kit release mobile --track <track>` in one macOS job: both preflights before either build, an Android failure stops iOS, one `production` approval for prod. It is release only (`promote` and `rollout` are rejected) and takes no `build`. Its concurrency group is `mobile`, so do not dispatch it together with an `ios` or `android` run on the same track: both can take the same next build number. A custom `runs-on` needs the Android SDK. The toolchain template's `distribute.yml` offers `mobile`. See [Releases](docs/releases.md).
- **setup action:** three inputs. `kvm: true` makes `/dev/kvm` usable by the runner user on Linux, for the Android emulator. `kotlin-cache: true` redirects the Kotlin toolchain's cache dirs into `RUNNER_TEMP` and caches them, so a hand-written `~/.cache/JetBrains/Kotlin` cache step can go (the toolchain template's `ci.yml` now uses it). `xcode: '26.2'` selects that Xcode with `xcode-select` on macOS: `Xcode_<v>.app`, else the highest stable `Xcode_<v>.*`, a beta or release candidate only when nothing else matches, and a failure that lists the installed ones. All default to off, and each is a no-op on the other OS. See the [setup action](.github/actions/setup/README.md).
- **ci:** `baseline-profile.yml` is a reusable workflow that runs a Gradle task (`task`) through `kit gradle` on a Linux runner with KVM and opens a pull request with the files named in `paths`. The branch (`branch`, default `chore/baseline-profile`) is force-pushed each run and its pull request is reused; no change means no pull request. `body` sets the pull request's body and `labels` (comma- or newline-separated) are added to it, where a label the repo lacks is a warning. The build job has read-only permissions and no token; a second job applies the patch, fails if it touches anything outside `paths`, and holds the token only to push and open the pull request. Pass the `PR_TOKEN` secret when the pull request must start CI. See [Releases](docs/releases.md#regenerating-the-baseline-profile-in-ci).
- **doctor:** a `leftovers` check warns about tooling a repo wrote before kit covered it: a `Gemfile` that declares no gems in a repo that releases to iOS or Android, a `package.json` beside a `gradle` or `kotlin` target whose scripts only echo, and a workflow step that runs `bun install` straight after the `jordond/kit/.github/actions/setup` step. It says nothing when it finds none, and `--fix` never deletes them. See [Doctor](docs/doctor.md).
- **agents:** the `kit agents upgrade` prompt carries a checklist of leftovers to check against the repo: what `kit doctor` lists under `leftovers`, a Renovate rule the preset covers, Worker secrets the code treats as optional, hand-written Gradle config a kit plugin replaces, and comments or docs that name a script the repo no longer has. `DECLINED.md` adds configurable BuildInfo constant names, apt packages and Playwright browsers in the setup action, a generated session-start script, a `githubSecrets` entry that push skips, deriving `env.workerSecrets`, an R2 object helper, a second path to an overridden built-in, App Review screenshots from `kit iap`, `--deploy-all`, ignoring lines in the codegen drift check, keeping a target out of bare `kit dev`, `kit icons`, reading app files through `adb root`, a `d1 info` helper, and `KIT_DEV` for a repo's own type check of `.kit/`. See [Agents](docs/agents.md).
- **init:** the scaffolded `lefthook.yml` checks for kit before it runs `kit lint --staged --fix`, so a clone without kit fails the hook with the install command (`bun add -g @jordond/kit`, or `bun install --cwd .kit`) instead of "command not found". New scaffolds only: an existing `lefthook.yml` is not rewritten. See [Scaffolding](docs/scaffolding.md).
- **env:** an `env.outputs` entry can be `{ base64: 'GOOGLE_SERVICES_B64' }`: the file is the decoded bytes of that `.env` key, mode 0600, for a secret file a build reads (`google-services.json`, a keystore). `kit env sync` leaves the file alone when the key has no value, and an invalid value is exit 3 naming the key and path. `kit env sync [paths…]` renders only the named outputs and validates only the keys they read, so it works on a CI `.env` that holds part of the schema. `kit env push --worker-env <name>` pushes Worker secrets to that wrangler environment (`wrangler secret put --env <name>`) and skips GitHub; a target whose `envs` lack the name is skipped, never pushed to its default environment, and an empty name is refused. `kit env check --workers` takes `--worker-env` as an alias of `--env`. See [Environment](docs/env.md).
- **release:** `release.before` lists kit commands, without the `kit` prefix, that run first among the preflight steps of a mobile release, once per `kit release mobile`: `before: ['env sync app-env.properties apps/android/google-services.json']` renders the files the build reads. Entries are split on spaces and take no quotes. The files must be gitignored: a step that leaves uncommitted files stops the release (exit 4). `release promote`, `rollout` and `release.services` do not run it. A workflow step that ran `kit env sync` before `kit release` can go. See [Releases](docs/releases.md).
- **gradle:** the `dev.jordond.kit.*` plugins have a docs page: the settings snippet, catalog keys, `kit { }` options and what each plugin replaces. The optional catalog key `app-android-sdk-compileMinor` (an integer) sets the minor API level of `compileSdk` in `android.application`, the `android.baseline` producer and `targets { android() }`. `targets { js(nodejs = true) }` adds a Node.js target beside the browser one, and `js(browser = false, nodejs = true)` is Node only; `js()` is browser only, as before. `buildInfo { versionKey = "api-server-version" }` makes `VERSION_NAME` that catalog version alone, for a module versioned apart from the app, and `app-android-version` is not required then. `dev.jordond.kit.release` on a Kotlin/JVM module generates BuildInfo too, so a server's hand-written version task can go. See [Gradle plugins](docs/gradle.md).
- **commands:** `kit …` in a config command string or in a child a repo command starts runs the kit that is running: its launcher dir is first on the child's `PATH`. It is added once, so a kit started by a kit does not grow `PATH`. Outside a project nothing is added. A `bunx kit` or `./node_modules/.bin/kit` prefix in a command string can go. See [Configuration](docs/CONFIG.md).
- **commands:** a repo command whose `remote` holds gets `cloudflare.accountId` pinned as `CLOUDFLARE_ACCOUNT_ID` for every child it starts, with a literal id and `'from-wrangler'` as well as `'from-env'`, so a stale id exported in the shell cannot retarget it; `'from-wrangler'` exits 3 there when the wrangler config has no `account_id`. Built-ins are unchanged. A CI step that runs a `remote` repo command no longer needs its own `CLOUDFLARE_ACCOUNT_ID`. `@jordond/kit` exports `readWranglerConfig(dir)`, `childEnv(env?)` (the environment for a raw `Bun.spawn`, with the pin and kit on `PATH`), `pinCloudflareAccount(ctx)`, `d1Query(ctx, sql, { db, remote, statement, env, write })`, `kvGet` and `kvPut`. The store helpers run wrangler from the owning target with the account pinned, default to the local store, and never prompt. Under `--dry-run`, `kvPut` and a `d1Query` with `write: true` log and do nothing; a write without `write: true` still runs. See [Repo commands](docs/commands.md#d1-and-kv).
- **commands:** `resolveDevice`, `launchApp`, `pushAppFiles` and `readAppFile` from `@jordond/kit` cover a seed flow on a simulator or emulator: pick the device, replace files in the app's storage, start the app, read a file back. Paths are relative to the iOS data container or Android `/data/data/<package>`, as in `fixtures.files`. `pushAppFiles` refuses a physical iPhone or iPad, writes nothing under `--dry-run`, and never copies a link. `readAppFile` returns undefined for a missing file and throws when the storage cannot be reached; on Android it reads through `run-as` only, so the build must be debuggable. See [Repo commands](docs/commands.md#devices-and-app-storage).
- **qa:** `kit qa <platform> --record <dir>` records the screen at native size while each stage runs, one file per stage (`<dir>/<suite>.<ext>`). An Android emulator writes MP4, or WebM on an older emulator that refuses `.mp4`; a simulator writes `.mov`. `--json` gives the path written as the stage's `recording`, and `recordingTruncated: true` when the emulator's 180 s limit cut it short. A failed run keeps its video. A physical Android device is refused. `startScreenRecording(ctx, target, device, file)` and `recordingExt(target)` are exported for a repo command that records on its own. See [Maestro](docs/maestro.md#recording-the-screen).
- **release:** `versions.commitMessage` sets the `kit version bump` commit subject; `{changes}` is `ios 1.5.0, android 1.5.0`. The default is `chore(release): {changes}`, as before. It is one line and must contain `{changes}`. `'chore(release): {changes} [skip ci]'` keeps CI off the bump commit; leave the marker out with `--pr`, where it also skips the pull request's checks. A message that drops the `chore(release):` prefix shows up in `kit changelog`. See [Configuration](docs/CONFIG.md#versions).
- **release:** `kit release ios|android|mobile --since <ref>` starts the default notes at a tag or commit instead of the newest `<platform>/v*` tag, for a first release in a repo that already has other tags. The ref is resolved to a sha and must be an ancestor of HEAD; otherwise the release fails with exit 2 before any lane. It conflicts with `--notes`. See [Releases](docs/releases.md).
- **deps:** `kit deps wrapper` downloads the Kotlin toolchain dist the wrapper pins, hashes it and writes `kotlin_cli_sha256` into `kotlin` and, when it exists, `kotlin.bat` (which also gets the version). The download root must be https (`http` only for localhost), a redirect that drops to `http` is refused, and the hash is checked against the registry's `.sha256` file: a mismatch writes nothing, and a registry without the file gives `verified: false`. `--dry-run` downloads nothing. It needs `toolchain` in the config and no `package.json`. A target named `wrapper` can no longer be narrowed to by name in `kit deps`. See [Dependencies](docs/deps.md).
- **deps:** `github>jordond/kit//renovate/kotlin-toolchain` is a Renovate preset for a Kotlin toolchain app. It reads the wrapper's `kotlin_cli_version` and the Maven coordinates written inline in a `module.yaml`, groups the toolchain into one PR, and skips the registry's nightly (`-dev-`) builds. The toolchain template extends it. A repo that sets `enabledManagers` must list `custom.regex`. `kit deps wrapper` then writes the checksum on the PR branch; the docs have a workflow for it. See [Dependencies](docs/deps.md#renovate).
- **affected:** the workspace packages a target depends on also select it, transitively: a change under `packages/shared` selects its dependents, for `--staged` too and for targets with `unclaimed: false`. A dependency counts by package name, whatever the version spec, and by `link:`, `file:` and relative specs. `affected.dependencies` defaults to `true`, which only adds: the dir stays unclaimed, so no config selects fewer targets than before. `'claim'` makes such a change select only the dependents, so a `paths` entry that only named a workspace dependency can go; `false` turns it off. See [Configuration](docs/CONFIG.md#affected).
- **affected:** `'@jordond/kit'` is a `paths` entry for a change to the kit pin: kit adds it to the changed files when a line naming `@jordond/kit` changed in the root or `.kit/` `package.json` or lockfile. Only targets listing it are selected by it, so a target with `unclaimed: false` can follow the pin without listing the whole lockfile. `--staged` never has it. See [Configuration](docs/CONFIG.md#affected).
- **dev:** a target's `dev` takes `watch` and `ready`, for a server that serves what a compiler writes: `dev: { watch: 'bun run build:watch', ready: { file: 'dist/index.js' } }`. The watchers start first in the target's `dir`; `run` stays the kind's default and waits until `ready.file` exists or a watcher prints a line matching `ready.line`, for `timeout` seconds (default 120). Without `ready`, `run` starts at once. A watcher that exits non-zero fails the lane, and kit stops the watchers when the server ends. A lane with `watch` is not attached to the terminal. A script that started the compiler and the server together can go. See [Affected targets, timings and clean](docs/verbs.md#dev-watch-and-ready).
- **verbs:** `workspace.lint` and `workspace.format` take `{ run, files }`, for a tool that covers some files rather than every target: `lint: { run: 'ktlint', files: ['**/*.kt', '!**/build/**'] }`. Under `--staged` the command gets only the staged files that match `files` and is skipped when none do. With `files` set it does not turn the targets' own `lint` or `format` scripts off, so set `lint: false` on a target the tool already covers. A string value behaves as before. See [Configuration](docs/CONFIG.md#workspace).
- **codegen:** when a drifted file has a `wrangler types` header and neither the wrangler config declares `secrets` nor the command passes `--env-file`, `kit codegen --check` says why the output differs between machines (wrangler reads `.dev.vars` or `.env*` beside the config) and how to pin it. It finds the wrangler config through the header command's `--config` or `-c`, else the nearest one above the file. See [Configuration](docs/CONFIG.md).
- **build:** `kit build <target> --apk` builds a release APK on a Kotlin toolchain target too (`./kotlin build -m <module> -p android -v release`), signed with the upload key from `ANDROID_KEYSTORE_*` the way `kit release android` signs (`module.yaml` signing is set for the build and restored after), or with the module's own `settings.android.signing` when no `ANDROID_KEYSTORE_*` is set; the output and `--json` (`signing`) say which. `--json` for `--release` and `--apk` adds `artifact` (and `artifactCopy` on Gradle). `--apk` now fails (exit 4) when the APK has no signature in its content or is named `-unsigned.apk`, and on the toolchain when a build signed from the secrets wrote no APK. A `module.yaml` left patched by an interrupted run is refused, by `kit release android` too. Nothing is uploaded, tagged or bumped, and `release.preflight` does not run. See [Releases](docs/releases.md).
- **ci:** `pr-accept.yml` with `kit accept comment` and `kit accept apply` commits a CI artifact's regenerated files (licence reports, visual baselines) to a pull request branch when a tick-box in a bot comment is ticked, pushed as a GitHub App (`CI_APP_ID` and `CI_APP_PRIVATE_KEY_BASE64` in the `ci-commit` environment) so the commit starts CI. The approval is bound to the artifact the comment showed (its id and a content digest), the push is never forced, never goes to the default or a protected branch or a fork, the App key and token stay out of every child process and log, and the token is revoked afterwards. It has not run against GitHub yet: read the residual risks in the page before adopting it. See [PR accept](docs/pr-accept.md).
- **commands:** a negative number (`-33.8,151`, `-.5`) is a value, not flags: as a positional, and after a long option (`--lat -33.8`), unless the command declares a digit as a short flag. After a short option write `-l=-33.8`. Anything else that starts with `-` still needs `--flag=value`. See [Repo commands](docs/commands.md).
- **commands:** `emitJson(value)` is exported from `@jordond/kit`. A repo command that writes its own `--json` document and then throws a `KitError` (or sets the exit code) no longer gets a second `{ ok: false }` document from kit. A second `emitJson` call in one run writes nothing and warns on stderr. See [Repo commands](docs/commands.md).
- **commands:** `kvDelete(ctx, key, opts)` and `kvList(ctx, { …, prefix })` for a worker target's KV binding, and `d1Execute(ctx, file, { db, remote, env })` to run a SQL file on a `cloudflare.d1` database. All run wrangler from the owning target with the account pinned and never prompt. `kvDelete` and `d1Execute` log and run nothing under `--dry-run`. Deleting an absent key resolves, `kvList` returns every matching key (wrangler has no limit: bound it with `prefix`), and a missing SQL file exits 2. See [Repo commands](docs/commands.md#d1-and-kv).
- **devices:** `devices.ios.simulators` and `devices.android.avds` choose the device type of a simulator or AVD kit creates. `devices.ios.simulators: { 'pvcr-iphone': 'iPhone 17 Pro Max' }` creates a missing `pvcr-iphone` as that type (a `simctl` device type name, any case, or identifier) on the newest iOS runtime that supports it, instead of the newest, largest iPhone. `devices.android.avds: { shots_pixel: 'pixel_9_pro_xl' }` does the same for an AVD, still on the Play image. A missing simulator whose name is itself a device type name (`--device "iPhone 17 Pro Max"`, `maestro.devices.ios`) is created as that type. An unknown type, a type of the wrong family, or a missing runtime fails before anything is created, with close names in the hint. An existing simulator or AVD is used as it is: when its type differs from the configured one, kit warns and names the delete command. See [Configuration](docs/CONFIG.md).

### Fixes

- **devices:** `--device <name>` takes the name of an existing simulator or AVD, or one named in `devices.ios.simulators` / `devices.android.avds` (created as its type when missing), in `kit shots`, `kit qa`, `kit app install|run|uninstall|clear`, `kit fixture load|dump`, `kit device statusbar` and the exported `resolveDevice`, as `kit device boot` does. A name that is not up boots (after the usual confirm, `--yes` or `--dry-run`) and its UDID or serial is driven; a simulator UDID, an adb serial and a physical device's id are used as given. A simulator's name used to be taken for a physical device ("kit builds a simulator app, which a physical device cannot run"). See [Devices](docs/devices.md).
- **commands:** a failed `d1Execute`, `d1Query` or KV helper reports wrangler's `[ERROR]` lines, not the blank lines and `Logs were written to` line it ends with. `d1Execute` streams wrangler's output to stderr as it runs (stdout stays free for `--json`) and takes `onLine?: (line) => void`, called for each line, so a command can watch for a marker. See [Repo commands](docs/commands.md).
- **release:** `kit release setup` no longer pushes a key to GitHub under its own name when the config feeds that secret from another key (`{ name: 'MATCH_GIT_URL', from: 'MATCH_GIT_URL_CI' }`), which overwrote the value CI uses. It names each key it skipped and why, and does not ask about GitHub when every secret is fed that way.
- **help:** an optional positional prints as `[region]` and a `multiple` one as `<targets…>` or `[targets…]`, in the Usage line and the Options table.
- **help:** a `.kit/commands/<dir>/` directory with no `<dir>.ts` shows its subcommand names (`get, history, set`) as its description in `kit --help`, and `kit accept` has a description.

## 0.26.1 (2026-12-07)

### Features

- **release:** `kit release mobile --track <track>` releases Android and iOS in one run. Both platforms pass their preflight and get their build number before either is built, and one confirmation covers both. Android releases first; when it fails, iOS is not released. It takes `--notes`, `--listing` and `--skip` for both, `--code`, `--rollout` and `--draft` for Android and `--build` for iOS, and `--json` writes one document, `{ ok, track, releases }`. It needs `release.ios` and `release.android`. A `release.services` entry can no longer be named `mobile`. See [Releases](docs/releases.md).
- **release:** `release.ios.phasedRelease: false` submits an App Store release without Apple's 7-day phased release, from `kit release ios --track prod` and `kit release promote ios --to prod`. The default is `true`, as before. Android's equivalent is `release.android.prodRollout: 1`. See [Configuration](docs/CONFIG.md).

## 0.26.0 (2026-12-07)

### Features

- **affected:** a target with `affected: { unclaimed: false }` is selected only by files it claims (its `dir` or `paths`), never by a changed file no target claims (a README, docs, `.github/**`). Unlike `affected.ignore` it changes one target, so local `--affected` for the others is unchanged. kit's own files (`kit.config.ts`, the kit pin and its lockfile) are unclaimed too: list them in the target's `paths` when a change to them must run it. On a root target without `paths` it is a config error. See [Configuration](docs/CONFIG.md).
- **affected:** a GitHub Actions run whose event has no base (`workflow_dispatch`, `schedule`) compares against the payload's `repository.default_branch` through the compare API when the checkout has no local default branch. A compare listing no files selects no target.
- **deploy:** `kit deploy <target> --preview --no-build` uploads what is already built instead of running the target's build first, so files a workflow added to the output (screenshots) are kept. kit checks that the wrangler config's `assets.directory` and `main` exist. `--alias <name>` sets the preview alias instead of the one from the branch. Arguments after `--` go to `wrangler versions upload` (`-- --tag pr-12 --message "PR #12"`), and `--json` prints `{ url, version, alias }`. See [Cloudflare](docs/cloudflare.md).
- **env:** `kit env check --workers [targets…]` runs `wrangler secret list` on each Worker in `env.workerSecrets` (or the ones named; `--env <name>` for a wrangler environment) and reports the names it lacks, with `kit env push --target <target>` as the fix. A Worker whose list cannot be read is an error. It is opt-in, so `kit env check` reaches no further than before without it, and it works as a deploy step: `deploy: { before: ['env sync', 'env check --workers edge'] }`. `--json` adds `workers: { <target>: { status, missing, error? } }`. See [Environment](docs/env.md).
- **commands:** `checkWorkerSecrets(ctx, targets?, { env })` from `@jordond/kit` returns what `kit env check --workers` finds, per target (`{ status, missing, optionalMissing, error? }`), so a repo command can act on a Worker's secrets without its own `wrangler secret list`. See [Repo commands](docs/commands.md).
- **env:** a `env.workerSecrets` entry can be `{ name: 'AUDIO_PROVIDER_API_KEY', optional: true }`. `kit env check --workers` reports an optional name the Worker lacks as a warning (`optionalMissing` in `--json`, one per target) and the target stays `ok`; `kit env push` skips one with no value in `.env` with a note. Required names behave as before. See [Environment](docs/env.md).
- **agents:** with `KIT_DEV=<kit checkout>`, `kit agents upgrade` takes the range from the repo's pin to the newest section of the checkout's `CHANGELOG.md` and never runs `kit upgrade`, and its prompt tells the agent to keep the pin and `KIT_DEV`. `kit check kit` type-checks `.kit/` against the checkout's built `dist/*.d.ts`, and its `vp lint` leaves compiler diagnostics to `tsc` (the linter reads each file's own tsconfig). A `~` at the start of `KIT_DEV` means `$HOME`, for shells such as fish that do not expand it. Unreleased kit changes can be tried in an app without publishing. See [Agents](docs/agents.md).
- **agents:** the package ships kit's docs (`docs/*.md`). `kit agents upgrade` names their installed path and asks the agent to check each gap before reporting it: remove an override and compare `kit <verb> <target> --dry-run` before and after, and look a hand-written step up in the docs. `DECLINED.md` adds Gradle parallelism and memory settings for CI, tasks the default `test` leaves out, CI-only subsets of a target's verbs, R2 lifecycle rules and custom preview comments.

## 0.25.0 (2026-12-06)

### Breaking

- **verbs:** an `astro` target's `astro check` fallback moved from `lint` to `typecheck`. `lint` runs the target's `lint` script or nothing; `typecheck` runs its `typecheck` script, else nothing when `workspace.typecheck` is set, else `astro check`. `lint: false` on an astro target that was only there to stop a second `astro check` can go. A `lint` script that itself runs `astro check` (`"lint": "astro check && vp lint"`) now runs it twice under `kit check`: split it into `"typecheck": "astro check"` and `"lint": "vp lint"`.
- **test:** a Gradle target's default `test`, and `kit test <target> -m <module>` without `-p`, run `kitHostTest`, a task kit registers in every project through an init script that ships in the package. It depends on every JVM/host `Test` task except release variants: `testAndroidHostTest` and `jvmTest` in Kotlin Multiplatform modules, `testDebugUnitTest` in Android ones, `test` in JVM ones. The plain `test` task it replaces skipped Kotlin Multiplatform modules, which have none, and `-m shared` failed with "task 'test' not found". Device, connected and Kotlin/Native simulator tests are not run. A configured `test` and `-p <platform>` are unchanged; `test: ':shared:testAndroidHostTest'` and the like can go.
- **commands:** `kit preview` is a built-in, so a repo command at `.kit/commands/preview.ts` without `override: true` is now an error when `kit preview` runs. Delete it if it only ran the target's `preview` script; otherwise rename it or set `override: true`.

### Features

- **affected:** `affected.ignore` lists files that affect no target (`['**/*.md', 'docs/**', '.github/**', '!.github/workflows/ci.yml']`), with the syntax of `targets.<name>.paths`. It applies to `kit affected` and `--affected`, not `--staged`. See [Configuration](docs/CONFIG.md).
- **affected:** a target at the repo root (`dir: '.'`) with `paths` is selected only by its `paths`, not by every change. Without `paths` it still takes every change.
- **affected:** in GitHub Actions, with no `--base`, kit compares against the event's base: a pull request's base commit, a push's `before`, a merge group's base. A push to main no longer reports every target because HEAD is the base; a new branch's first push does, with reason `new-branch`.
- **affected:** when the base commit is not in the local history (a shallow or sparse checkout) in GitHub Actions, kit asks GitHub's compare API for the changed files, with `GH_TOKEN` or `GITHUB_TOKEN` from the step's env. No `fetch-depth: 0` is needed. 300 or more files, or a failed call, reports every target. `--json` adds `baseSha` and `source` (`git` or `github-api`). See [kit affected](docs/verbs.md) for a `changes` job that replaces `dorny/paths-filter`.
- **preview:** `kit preview <target>` runs one target's `preview` package script (Vite, Astro and the like serve the production build), after installing a missing `node_modules`. Arguments after `--` pass through. Not to be confused with `kit deploy --preview`.
- **build:** `release.android.artifact` names a copy of the release artifact that `kit build --release` (or `--apk`) makes beside Gradle's own: `'{name}-{version}'` gives `whalesay-1.4.0.aab`. `{version}` comes from `versions.keys.android`; `{ext}` is added when the template has none. Gradle's file is left in place, so its up-to-date check holds.
- **shots:** `shots.pages[].downscale` (2 to 4) renders the page at its `width` and `height` and writes it that many times smaller, box-filtered, still RGB with no alpha and the same bytes every run. Width and height must divide evenly. A page drawn at twice its size and shrunk with ImageMagick can drop the ImageMagick step.
- **build:** in CI, `kit build <kotlin target> -p iosSimulatorArm64` (every `-p` an iOS simulator) compiles unsigned: kit points `XCODE_XCCONFIG_FILE` at an xcconfig with `CODE_SIGNING_ALLOWED = NO`, after any xcconfig the environment already names. A CI xcconfig that only turned signing off can go. `kit app build` and `kit qa` still sign.
- **agents:** `kit agents upgrade` hands the agent kit's declined requests (`DECLINED.md`, in the package), each with its reason, so a workaround kit has decided not to replace is not reported as a gap again.

### Fixes

- **deploy:** `kit deploy --preview` checks `--env` and the target before it installs `node_modules`, as `kit deploy` does.

## 0.24.0 (2026-12-06)

### Breaking

- **verbs:** a failing install or `before` step stops `kit lint`, `format`, `typecheck`, `test` and `build`, without `--bail`, as `kit deploy` and `kit dev` already did and as the docs said. In 0.23.0 the targets behind a failed `before` still ran.
- **build:** `kit build --release` on a Gradle or Kotlin target has ignored the target's `build` since 0.23.0 and runs the kind's release task, unless `build.release` names one. That was listed as a feature; it is a breaking change for a `build` that was meant for release builds too (`['bun run codegen', ':android:bundleProdRelease']`). kit now warns on stderr when it skips such a `build`. A `build` of debug tasks only (`:android:assembleDebug`) is skipped without a warning.

### Features

- **affected:** `kit affected [targets…] [--base <ref>] [--staged]` prints the targets a change affects, one per line, and runs nothing, by the rules `--affected` uses (the built-in `kit` target included). `--json` prints `{ base, affected, all, reasons }`. `--github-output` appends `affected=<json array>` and `<target>=true|false` for every target to `$GITHUB_OUTPUT`, so a job can run `if: needs.changes.outputs.client == 'true'`. See [kit affected](docs/verbs.md).
- **install:** under CI kit's install of a missing `node_modules` is frozen: `bun install --frozen-lockfile`, `pnpm install --frozen-lockfile`, `npm ci`, `yarn install --immutable` (Yarn 2+, by `.yarnrc.yml` or `packageManager`) or `yarn install --frozen-lockfile` (Yarn 1). An install root without a lockfile installs plainly. A target's local dependencies (`link:`, `file:`, relative paths) with a `package.json` of their own are installed first when their `node_modules` is missing.
- **deploy:** `kit deploy` installs a missing `node_modules` like the other verbs, after it has checked `--env` and the deploy command. `deploy.run: ['bun install', …]` can go.
- **build:** `kit build --release` with no target, or with several, release-builds the one Gradle or Kotlin target among them and builds the rest as usual. With none or several native targets it is still refused, and the error names them.
- **test:** a Gradle target's configured `test` list drops the Apple test tasks off macOS (`iosSimulatorArm64Test`, `iosX64Test`, `macosArm64Test` and the like; aggregates such as `iosTest` and `allTests` are kept), with a note on stderr and `skipped` in `--json`. `kit test client` then runs on a Linux runner. A list with nothing left skips the target. The default `test` and `-p` are unchanged.

### Fixes

- **verbs:** a set `workspace.lint`, `format`, `typecheck` or `test` turns off the package-script default of 0.23.0 for that verb, so a workspace command that already covers every target does not run twice. A value on the target still runs. Astro's `lint` falls back to `astro check`, as before 0.23.0.
- **verbs:** under `--staged`, `lint` and `format` run no package-script defaults: a script gets no file list and would rewrite unstaged files. Workspace commands and values on the target still run.
- **config:** an empty `mute` (`''`, `[]`, or an empty entry) is refused; it matched every line and hid all output. `kit doctor` reads the object form of a verb, so `lint: { mute }` no longer counts as replacing ktlint.
- **devices:** a simulator is an iPad by its device type, not its name, so `kit device shutdown ipad` and `kit device boot ios` find a simulator named `pvcr-ipad` correctly. `--device` with a UDID or adb serial (`emulator-5554`, `host:port`) that is not there is an error again, never a new device; a simulator by that name whose runtime is missing is an error, not a duplicate; and the create prompt names the device type and runtime kit will use. `kit device shutdown` takes `<ios|ipad|android>`.
- **agents:** the Claude Code hook runs the repo's kit when it is there and `kit` on PATH otherwise (`p="$CLAUDE_PROJECT_DIR"/node_modules/.bin/kit; [ -x "$p" ] || p=kit; exec "$p" agents hook`), so a worktree without `node_modules` does not fail every Bash call. `kit agents sync` and `kit doctor --fix` rewrite only hook commands kit wrote; another command ending in `kit agents hook` is kept and counts as installed.
- **agents:** `kit agents upgrade` asks before it runs `kit upgrade` itself; `--yes` skips the question. In CI, or with `--json`, it upgrades nothing without `--yes` and reports `{ ok: true, action: 'upgrade-available', from, latest }`. The prompt no longer lists `dev: { before }` or `test: { mute }` as overrides to remove.
- **docs:** a muted `kit dev` or `kit deploy` target has no attached terminal, so a prompt it shows cannot be answered. A `wrangler dev` started outside `kit dev` uses wrangler's own registry unless `CLOUDFLARE_DEV_REGISTRY_PATH` is exported.

## 0.23.0 (2026-12-06)

### Breaking

- **verbs:** `worker`, `vite` and `astro` targets run their own package script for `lint`, `format`, `typecheck` and `test` when `package.json` has one by that name. Worker and Vite targets had no default for the first three, so `kit check` skipped them; a repo with those scripts now sees them run. Astro's `lint` still falls back to `astro check` when there is no `lint` script. A value in `kit.config.ts` still wins, so `targets.<name>.lint: 'bun run lint'` and the like can go. See [Verbs](docs/verbs.md).
- **devices:** `kit device boot --device <name>` creates a simulator or AVD by that name when none exists, after the same confirmation as an unnamed boot (`--yes` skips it), instead of failing with `No simulator named …`. A simulator gets the newest, largest iPhone or iPad on the newest iOS runtime; an AVD gets the newest Pixel with a Google Play image. A running adb serial (`emulator-5554`) is used as it is.

### Features

- **config:** every verb takes the object form `{ run?, before?, mute? }`, not only `deploy`. `run` absent means the kind's default. `before` lists kit commands to run first, once per invocation and only when a target that declares it is selected (`dev: { before: ['env sync'] }`). `mute` is a regex source, or a list, whose matching output lines are dropped (`test: { mute: 'built with -gmodules' }`), the same filter `ctx.builtin(…, { mute })` applies. A muted `dev` target runs through prefixed output rather than attached to the terminal. See [Configuration](docs/CONFIG.md).
- **build:** `kit build --release` (and `--apk`) on a Gradle or Kotlin toolchain target runs the kind's release task, not the target's `build`, so a `build: ':android:assembleDebug'` no longer turns a release build into a debug one. `build: { release }` names a different release task or command, and `build: false` turns release builds off too. After a Gradle release build kit prints the path of the newest `.aab` or `.apk`.
- **config:** `kind: 'package'` for a plain TypeScript package: `lint`, `format`, `typecheck`, `test` and `build` run the same-named package script when there is one, and it has no `dev` or `deploy`. `kit add target` offers it.
- **commands:** `defineCommand({ cwd: 'root' })` runs a repo command from the repo root, wherever it was started; `ctx.callerCwd` is the directory it was started in (set in both modes), and `INIT_CWD` is set to it when unset. A passthrough command's child starts in the root too. See [Working directory](docs/commands.md).
- **device:** `kit device shutdown [ios|ipad|android] [--device <name|id>]` shuts a simulator or emulator down. On Android it waits, up to 30s, until the serial has left `adb devices`, so the next emulator does not take it. Without `--device` it takes the one running simulator or emulator, lists them when there are several, and exits 0 when there are none. A physical device is refused. `--json` prints `{ id, name, platform, wasRunning }`.
- **dev:** `kit dev` sets `CLOUDFLARE_DEV_REGISTRY_PATH` to `<root>/.wrangler/dev-registry` for every Worker target, unless it is already set. wrangler and the Cloudflare Vite plugin default to different registries, so a service binding from a Vite app could not find a Worker started by `wrangler dev`.

### Fixes

- **cloudflare:** a target of any kind with a wrangler config counts as a Worker for `kit doctor` (which then asks for wrangler) and for the account kit pins, as it already did for preview, rollback, logs and secrets. A Worker built by the Cloudflare Vite plugin is `kind: 'vite'` with its wrangler config beside it, and `kit init` runs `wrangler types` for it.

## 0.22.1 (2026-12-06)

### Fixes

- **agents:** the Claude Code hook that `kit agents sync --hooks` writes runs the repo's own kit by path, `"$CLAUDE_PROJECT_DIR"/node_modules/.bin/kit agents hook`, also when kit is installed at the root. It was a bare `kit agents hook`, and Claude Code runs hooks without `node_modules/.bin` on PATH, so the hook failed wherever kit was not also installed globally. `kit agents sync` and `kit doctor --fix` move an existing bare command to the new one.
- **agents:** the `kit agents upgrade` prompt has the agent report every workaround still in the repo as a kit gap, not only the ones a release in the range mentions. Agents read the old wording as "nothing new in this range" and reported no gaps while overrides that exist for a missing kit option stayed.

## 0.22.0 (2026-12-06)

### Features

- **agents:** `kit agents upgrade` prints a prompt for a coding agent that brings the repo up to the kit it now pins: `kit upgrade && claude "$(kit agents upgrade)"`. The prompt holds the changelog entries between the two versions, lists the repo commands that replace a built-in (`override: true`), `kind: 'custom'` targets and per-target verb overrides, and has the agent apply each entry, drop workarounds a release now covers, run `kit doctor` and `kit check`, report what kit still lacks as gaps with `file:line` evidence, and stop for approval before committing. The old version is the pin committed at `HEAD` when `kit upgrade` moved it; `--since` names it otherwise, and `--to` caps the range. When the pin has not moved and npm has a newer release, it runs `kit upgrade` itself and prints the prompt from the new copy, so from this release on it is one command. `--json` prints `{ prompt, facts }`. See [Upgrading](docs/agents.md#upgrading).
- **package:** `CHANGELOG.md` ships in the npm package, and each release tag gets a GitHub Release whose notes are that version's section. A tag whose version has no section in `CHANGELOG.md` is not published.

## 0.21.1 (2026-12-04)

### Fixes

- **check:** `kit doctor` and `kit check kit` no longer ask for `vite-plus` when the config sets `workspace.lint`. That command runs the repo's own linter over the tree, `.kit/` included, so the warning that `kit check` skips `.kit/` was false, and installing `vite-plus` added a second linter and formatter on the same files. A missing `typescript` is still reported, and `workspace.lint: false` still asks for `vite-plus`.

## 0.21.0 (2026-12-03)

### Features

- **release:** `--listing` on `kit release ios`, `kit release android` and `kit release promote` sends the store listing with a production release: the text in `release.<platform>.metadata`, and the screenshots when the repo has any. `kit release ios --track prod` creates the App Store version and submits it in one upload, so `kit release metadata push ios` before it found no version to edit and after it found one in review: screenshots could not change with a release. On iOS the listing now goes up in the upload that submits; What's New for `en-US` is still `--notes`, every other locale sends its `release_notes.txt`, and `review_information/` is never sent. On Android the listing is pushed once the build is in, and a failed push warns while the release stands. The files are checked before the build, with the checks of `metadata push`, and listed above the confirmation. Any other track is a usage error. `--json` adds `listing`, and a promotion on Android adds `listingPushed`. The reusable `mobile-distribute.yml` takes a `listing` input. See [With a release](docs/releases.md#with-a-release).

### Fixes

- **release:** the App Store release and promotion lanes set deliver's `skip_metadata` and `sync_screenshots` themselves. A `DELIVER_SKIP_METADATA` in the shell or a root `.env` skipped deliver's metadata step, which dropped the phased and manual release settings while the release reported success.

## 0.20.1 (2026-12-01)

### Fixes

- **release:** `kit release ios` and `kit release android` upload the dSYMs or the R8 mapping to Sentry also when the store lane fails after the build. A store lane can fail with the binary already in the store (`upload_appstore` uploads, then submits for review), and kit returned before the Sentry upload, so that build's reports had no symbols. The release still exits 1 and is not tagged. A build that fails, or an interrupt, uploads nothing. A failed symbol upload is now also a warning annotation on GitHub Actions, and `--json` reports `post` on a failed release.

## 0.20.0 (2026-12-01)

### Features

- **deps:** `kit deps` lists the Kotlin side of a Kotlin toolchain app: the versions in `libs.versions.toml` (`[libraries]` and `[plugins]`, by `version.ref` or inline `version`), in each `module.yaml` and the templates it applies (`settings.kotlin.version`, `settings.compose.version`, `settings.ktor.version`, `settings.kotlin.serialization.version`, raw `group:artifact:version` coordinates, compiler plugin dependencies), and `kotlin_cli_version` in the wrapper. Each is shown as current, latest stable and latest prerelease, from Maven Central and Google Maven; `KIT_MAVEN_REPOS` replaces both. A prerelease is never offered as the stable update, and a suffix that is not a prerelease marker (`-0.6.x-compat`, `-jre`) is part of the version's line, so only versions on the same line are compared. It is a listing: `update` and `latest` still change npm packages only. A lookup that fails is a warning on its row. `--json` adds `kotlin`. See [Dependencies](docs/deps.md).
- **deps:** a target takes `afterDeps`, a command (or a list) run in its `dir` after `kit deps update` or `kit deps latest` changed a package it installs. With none set, in a repo with no root `package.json`, a Worker target whose wrangler moved gets its own script that calls `wrangler types`, found by what it runs and never one that passes `--check`; a target with no such script gets the command printed (`cd admin && bun x wrangler types`). `afterDeps: false` turns that off. A repo with a root `package.json` runs `afterDeps` commands only. `--dry-run` lists the commands and `--json` reports them under `after`.
- **deps:** after `update` and `latest`, a package just moved that `bun.lock` still resolves a second time under a dependent, on another version, is warned about, with `bun why <pkg>` as the next step. `--json` lists them under `duplicates`.
- **doctor:** the `bun` check warns when the bun on PATH, the `bun` pin in `mise.toml` and `packageManager` (or `devEngines.packageManager`) disagree, and says which one CI installs.
- **doctor:** `ios-scheme` warns when the shared schemes folder of the configured Xcode project (`app.ios` or `release.ios`) has scheme files but none named after the configured scheme, and names the file to rename or delete. The Kotlin toolchain writes its scheme only into a folder that has none, so a renamed copy (`ios.xcscheme`) made every iOS build fail with `does not contain a scheme named "app"` while the check reported ok.

### Fixes

- **deps:** `kit deps` works in a repo with no root `package.json`. It ran `bun outdated` at the root and printed `missing package.json, nothing outdated`, and `kit deps latest` stopped with `ENOENT` on the root manifest. `deps`, `update` and `latest` now run in each target's install directory that has a `package.json`, in config order, then in `.kit/`; a target name narrows the run (`kit deps latest wrangler api`, and `kit` for the install dir), and `latest` installs only where it changed a manifest. `--json` reports per directory under `dirs`. A repo with a root `package.json` is unchanged.
- **setup action:** with `mise: true`, the action uses the bun pinned in `mise.toml` and skips `setup-bun`. It used to install its own resolved version (the `bun-version` input, `packageManager`, else 1.3.14) on top of the one mise installed, and that copy went first on PATH, so a repo that pins bun only in `mise.toml` ran 1.3.14 in CI and its pinned version locally. The order is now the `bun-version` input, the `mise.toml` pin, the manifest, then the default. The default is still 1.3.14, and falling back to it now warns that the repo pins no bun. The action prints the bun in use and where its version came from.
- **deps:** `kit deps update` reads bun 1.4's `bun outdated` table. Its rows of dashes were read as a package, so the update ran `bun update ------------------`.
- **deps:** `kit deps latest` on a range that is already at the latest version no longer counts as a change for `afterDeps`.

## 0.19.0 (2026-12-01)

### Features

- **iap:** `kit iap sync --replace-screenshots` deletes an App Store review screenshot that differs from the local file and uploads the file, for one-time products and subscription plans. It is the only delete `kit iap` sends, and without the flag nothing changes. It shows the count and the product ids and has you type `prod`; `--yes` does not skip it, and without a terminal it exits 2. A product in review, or one App Store Connect answers 409 for, is skipped with the reason and the rest carry on. If the upload fails after the delete, the run names the product as left without a screenshot and exits 1; `kit iap sync` again uploads it. `--dry-run` lists what it would replace. `--json` gains `stores.apple.screenshots` with the `planned`, `replaced`, `skipped` and `failed` ids. The flag does nothing for Google Play or RevenueCat.
- **release:** `kit release metadata push` with no platform pushes every platform that has `release.<platform>.metadata`, iOS first. All are checked before anything is uploaded, one confirmation covers them, and a lane that fails does not stop the other store's push. `--json` is then `{ action, dryRun, ok, platforms }`; with a platform named it is unchanged.
- **release:** `kit release metadata push --all` sends the listing text and the screenshots (the same as `--screenshots`).

## 0.18.3 (2026-11-29)

### Fixes

- **release:** `kit release ios` writes the shared scheme named by `release.ios.scheme` when its `.xcscheme` file is missing and the project has a target of that name. A Kotlin toolchain project git-ignores the file (the toolchain writes it on each iOS build), so a fresh checkout had none: fastlane then looked for a scheme named after the project and the build failed with `Couldn't find specified scheme 'app'`. The file is the toolchain's default scheme, and one that exists is never rewritten. With no file and no such target the release stops in the new `scheme` preflight (`--skip scheme`), naming the scheme and the file. `kit fastlane` writes a missing scheme too.
- **doctor:** a new `ios-scheme` check fails when `release.ios.scheme` is neither a shared scheme on disk nor one kit can write.

## 0.18.2 (2026-11-29)

### Fixes

- **init:** `kit init` installs a directory another target takes as a `file:` or `link:` dependency before that target (`packages/shared` before an `api/` that depends on it).

## 0.18.1 (2026-11-29)

### Fixes

- **distribute:** a `mobile-distribute.yml` caller must name every release secret under `secrets:`, also when the values are kept only in environments. The docs said such a caller passes none; its job then got every secret empty (`Missing release secrets: …`), because a reusable workflow's job gets an environment's secret only under a name the caller passes. The toolchain template's caller also passes `SENTRY_AUTH_TOKEN`.
- **env:** `kit env check` (exit 3) and `kit doctor` (`github-secrets`) report release secrets a `mobile-distribute.yml` caller does not name: `GitHub secrets not passed to mobile-distribute.yml: …`, `unpassed` under `github` in `--json`. It is read from the workflow files, so it is reported without `gh` too. Only a job that can run a release is judged, for the platform it names; `secrets: inherit` counts as naming all.
- **init:** `kit init` installs each target directory that keeps its own packages (a lockfile or `package.json` below the repo root) before it runs a binary from it. `wrangler types` failed with "Could not locate executable wrangler" in a repo with no root `package.json`.
- **init:** `kit init` runs a worker target's own `types`, `cf-typegen` or `typegen` script when it calls `wrangler types`, so the flags the committed types file was generated with apply. A bare `wrangler types` rewrote the file and added the names in `.dev.vars` to it.

## 0.18.0 (2026-11-29)

### Features

- **env:** `env.githubSecrets` takes `{ repo, environments, bundles }`; a list stays the repo level. A secret is a name or `{ name, from }`, a bundle builds one secret from several `.env` lines (`APP_DOTENV`), and `'@release'` stands for the release secrets of the configured platforms. `kit env push --github` runs `gh secret set NAME --env ENV` per environment and `--env <name>` narrows it. An environment must exist: kit stops naming it and never creates one. `kit release setup --github` puts each secret where the config places it.
- **env:** `kit env check` and a new `kit doctor` check (`github-secrets`) compare names per scope, flag a repo-level copy of an environment-only secret, and expect what a `mobile-distribute.yml` caller passes in the environments that job runs in.
- **cloudflare:** `cloudflare.accountId: 'from-env'` reads `CLOUDFLARE_ACCOUNT_ID` from the repo's `.env` and the shell. A command that reaches the account exits 3 when no id is set or the two disagree. A repo command marks itself with `remote`.
- **db:** `kit db restore --remote` shows the command and has you type the database's name. `--yes` does not skip it, and without a terminal it exits 2.
- **kit-target:** a built-in `kit` target over `.kit/`: `kit check kit` runs `vp lint`, `vp fmt --check` and `tsc --noEmit`, and `kit test kit` runs `bun test`, with no tsconfig, Vite+ config, scripts or `targets` entry in the repo. kit exports `@jordond/kit/tsconfig.json` (a repo's `.kit/tsconfig.json` is one line extending it), `@jordond/kit/vite` (the lint and format preset) and `@jordond/kit/zod` (the zod kit parses the config with). `typescript`, `vite-plus` and `@types/bun` are optional peers the repo installs; a verb whose tool is missing is skipped. `kit doctor` notes a `.kit/tsconfig.json` or `vite.config.ts` that only repeats the defaults and a zod `paths` pin; `--fix` rewrites a repeating tsconfig.
- **commands:** `@jordond/kit` exports the helpers repos kept in `.kit/commands/_lib`: `requireProject`, `requireTools`, `runCapture` and `runOrThrow` with `{ separate: true }`, `kitArgv` and `confirmTyped`.
- **init:** `kit init` runs `mise install` before the package install in a repo with a `mise.toml`, and `lefthook install` in a git repository with a `lefthook.yml`. A missing tool skips its step with a warning. Steps render as a tree with a spinner each.

## 0.17.0 (2026-11-29)

### Features

- **distribute:** `mobile-distribute.yml` takes an optional `APP_DOTENV` secret: the app's own build values as dotenv lines, written to `.env` before kit runs, so a CI release reads them as a local `kit release` reads the repo's `.env`.
- **distribute:** `mobile-distribute.yml` takes an optional `environment` input, the environment for every run that does not touch production (internal, alpha and beta releases, a promote to beta). Production runs stay in `production`. Empty, the default, keeps no environment. Name one to keep release secrets in environments instead of repo-level secrets.

## 0.16.1 (2026-11-28)

### Fixes

- **worker:** `kit open`, `kit logs`, `kit wrangler`, `kit deploy --preview` and `kit release rollback` take any target with a wrangler config in its directory, not only kind `worker`. A `vite` or `astro` site served by a Worker of its own was refused with "supports worker targets only". A preview of such a target runs its build before `wrangler versions upload`.

## 0.16.0 (2026-11-28)

### Features

- **upgrade:** `kit upgrade` moves `$schema` URLs. Every `"$schema"` in the repo's JSON that names a schema kit publishes (the product file's `iap.schema.json`) goes to the release's major.minor, so `kit iap check` no longer warns "names another kit version" after an upgrade. `--dry-run` lists the files and `--json` reports them as `schemas`. Files are found with `git grep`, so a repo without git keeps its URLs.

### Fixes

- **lint:** `kit lint` and `kit check` no longer run `ktlint` over git-ignored paths. ktlint does not read `.gitignore`, so a Kotlin project in an ignored dir (a scratch spike) failed the lint. `--staged` runs are unchanged.

## 0.15.0 (2026-11-27)

### Features

- **shots:** Play's foldable screenshots. `shots.foldable.slides` lists HTML slides (`{ name, file, shot, aspect, background }`), each drawn at one of Play's foldable aspects (`1:1`, `4:3`, `3:4`, `16:10`, `10:16`, `16:9`, `9:16`) and written by `kit shots export` to `<locale>/images/foldableScreenshots/`, numbered and owned apart from the phone set, whether the phone slides come from `shots.project` or `shots.slides`. The config takes 3 to 8 and wants one each of `1:1`, `4:3` and `10:16`. The Play API has no foldable image type, so `kit release metadata push` warns that they are to be uploaded by hand.
- **maestro:** a suite can name its `device` (an AVD or simulator, booted when not running), and on Android a `posture` (`adb emu fold|unfold` on a foldable emulator) and an `orientation` (turned by the emulator's sensor, which an unfolded foldable obeys where Maestro's `setOrientation` is ignored). The emulator is woken and its keyguard dismissed after a posture change.
- **maestro:** `--suite a,b` runs several suites in order on one build, as `shots.suites` does.

## 0.14.0 (2026-11-27)

### Features

- **shots:** `kit shots export` renders HTML slides. `shots.slides` lists HTML pages (`{ name, file, shot, background }`) that are drawn for every store set and locale in place of the slides of `shots.project`, under the same file names, flags and ownership rules; setting both is a config error. The page is told its set, target, locale and raw shot through `data-kit-*` attributes on `<html>`, `--kit-shot`, `<img data-kit-shot>` and the query string. kit picks each set's device scale factor.
- **shots:** `shots.suites` lists the Maestro suites `kit shots <target>` runs in order on one build, so `kit shots <target>` then `kit shots export` is the whole flow when some screenshots need a second fixture.
- **commands:** a repo command's boolean flag with `default: true` takes `--no-<flag>` without `negatable: true`, and help shows it as `--[no-]<flag>`.

### Fixes

- **shots:** `kit shots pages` no longer renders through a viewport narrower than headless Chrome's 500 CSS px minimum, where the page was laid out wider than asked and cropped without an error. A `shots.pages` entry whose `width / scale` is under 500 is now a config error that names the scale to use, and every render fails when the page reports a viewport other than `width / scale` by `height / scale`. A config that relied on a narrower viewport fails to load until its `scale` is lowered.

## 0.13.1 (2026-11-27)

### Fixes

- **release:** `kit release android` (Kotlin toolchain, `release.android.sentry` set) no longer fails with "wrote no R8 mapping" when R8 is up to date. The mapping is now taken from the build output of the AAB that was built, whatever its mtime, instead of only a `mapping.txt` written during this build. A build with no mapping at all still fails.
