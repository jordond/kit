# Releases

kit owns the release flow; one shared `fastlane/Fastfile` (shipped in this package) runs the lanes.
Each app keeps a one-line Fastfile in its fastlane dir (`release.fastlaneDir`, default `gradle.root`,
then the repo root):

```ruby
import(ENV.fetch("KIT_FASTFILE") { UI.user_error!("Run fastlane via `kit fastlane ...` or `kit release ...`") })
```

No Appfile, Matchfile, Pluginfile or app Gemfile: inputs reach the lanes as `KIT_*` env vars, and
`kit init` installs kit's bundle (frozen, in `~/.cache/kit/bundle`).

| Command                                                                              | Does                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kit version show`                                                                   | Version names from `versions.file` and the last release tags                                                                                                                                                                |
| `kit version bump <patch\|minor\|major> [--platform ios\|android\|all\|<service>]`   | Edit the TOML value, commit `chore(release): …` (`versions.commitMessage` rewords it), push (`--no-push`, `--pr`)                                                                                                           |
| `kit release ios\|android --track internal\|alpha\|beta\|prod`                       | Preflight → next build number from the store → confirm → build → upload → tag `<platform>/v<version>+<build>`                                                                                                               |
| `kit release mobile --track internal\|alpha\|beta\|prod`                             | Both platforms in one run: both preflights, one confirmation, then Android, then iOS                                                                                                                                        |
| `kit release <service>`                                                              | `release.services.<name>`: build, deploy, tag `<name>/v<version>`. A service cannot be named after a release command (`ios`, `android`, `certs`, `setup`, `status`, `promote`, `rollout`, `metadata`, `rollback`, `mobile`) |
| `kit release rollback <service> [--to <version-id>]`                                 | Worker services only: `wrangler rollback`; tags stay put (see [Cloudflare workers](cloudflare.md))                                                                                                                          |
| `kit release certs [--add]`                                                          | match `appstore`, readonly; `--add` creates only what this app is missing (never nuke)                                                                                                                                      |
| `kit release setup android\|ios`                                                     | Create and store the release secrets in `.env` and GitHub Actions (see [Release secrets setup](#release-secrets-setup))                                                                                                     |
| `kit build <target> --apk`                                                           | A signed release APK, built locally: no store call, tag or bump (see [A local release APK](#a-local-release-apk))                                                                                                           |
| `kit fastlane …`                                                                     | fastlane with kit's env and the ASC/Play key files                                                                                                                                                                          |
| `kit release status [ios\|android]`                                                  | The TOML version and the latest build per store track (`--json`)                                                                                                                                                            |
| `kit release promote <ios\|android> --from alpha\|beta --to beta\|prod`              | Move a build the store already has to a later track: no rebuild, no upload                                                                                                                                                  |
| `kit release rollout <ios\|android> --percent <1-100>\|--halt\|--resume\|--complete` | Change the production rollout of the released build                                                                                                                                                                         |

- `kit release mobile` takes the flags the two commands share (`--track`, `--notes`, `--listing`,
  `--skip`), plus `--code`, `--rollout` and `--draft` for Android and `--build` for iOS. Both platforms
  pass their preflight and get their build number before either is built, and one confirmation covers
  both. Android releases first; when it fails, iOS is not released. When iOS fails, Android stands:
  retry with `kit release ios`. `--json` writes one document: `{ ok, track, releases }`, each release
  as its own command reports it. It needs `release.ios` and `release.android`.
- Production exposure is set in `kit.config.ts`: `release.android.prodRollout` (default `0.1`; `1` is
  every user at once, `--rollout` overrides it) and `release.ios.phasedRelease` (default `true`;
  `false` reaches every user when you release the approved version).
- `kit release status`: Android lists every Play track (version codes and release names); iOS lists
  `testflight` (one build list for every group) and `prod` (the live App Store build and its phased
  release state; `unknown` with a warning and `phasedError` when it could not be read, which is not
  the same as having none). A track the store will not answer for is `unknown` with a warning; the command fails
  only when a platform has no readable track.
- `kit release promote`: `--build` picks the build number / version code (default: the latest on the
  source track). It runs the branch check, the store credentials, `release.preflight` and the same
  confirmation as a release to `--to`. A promotion never tags: a tag names a build, not a track
  (release notes are computed from the last `<platform>/v*` tag), so the tag from the build's first
  release stands. When `<platform>/v<version>+<build>` is missing, kit warns and prints the `git tag`
  command to run on the commit that built it (`tagExisted` and `tagCommand` in `--json`); HEAD is not
  that commit.
  `--dry-run` prints the plan and runs nothing.
  - **Internal builds are never promoted** (`--from internal` exits 2): they are compiled with
    `KIT_INTERNAL` set, so a later track needs `kit release <platform> --track <track>`.
  - Android: `--rollout` (prod, default `release.android.prodRollout` or 0.1) and `--draft` work as in
    `kit release android`; `--notes` sets the changelog except on production.
  - iOS: `--app-version <x.y.z>` promotes a build from before a version bump (default: the TOML version);
    it is the lane's app version and the tag's version. On Android it is a usage error (the version
    code alone finds the release).
  - iOS: the build must be in the source tester group (`release.ios.testflightGroups.<from>`, default
    the track name). A build that never reached it, an internal build included, is refused with
    exit 1, `--build` or not; so is a destination group the app does not have.
  - iOS: the source group must receive its builds explicitly, as `kit release ios --track alpha|beta`
    distributes them. A group with automatic distribution (App Store Connect's default for an
    internal group) holds every upload, internal builds included, and kit cannot tell them apart
    there: promoting from it is refused. Turn automatic distribution off for that group, or point
    `release.ios.testflightGroups` at one without it.
  - iOS: `alpha → beta` distributes the build to `release.ios.testflightGroups.beta`;
    `→ prod` submits it for App Store review (manual release, phased unless
    `release.ios.phasedRelease` is `false`) and requires `--notes`.
- `kit release rollout` takes exactly one action. `--percent`, `--resume` and `--complete` widen
  production exposure, so they use the `prod` confirmation: type `prod` locally (`--yes` doesn't skip,
  `--yes-prod` does), the `production` environment's reviewers in CI. `--halt` is the emergency brake: a prompt that
  `--yes` skips. `--dry-run` runs nothing.
  Android changes the production staged rollout; `--percent 100` completes it, and a halted rollout
  must be resumed before its percentage changes. Only a rollout in progress (or, for `--resume`, a
  halted one) is touched, never a draft; `--build <version code>` names the release when the track
  holds more than one, and the result names the version code that changed. A release halted at 100%
  has no staged rollout to resume: `--resume` says so, use `--complete`. The App Store has no percentage (a phased release
  follows Apple's 7-day schedule), so `--percent` is a usage error on iOS: `--halt` pauses the phased
  release, `--resume` and `--complete` do what they say.
- Build numbers are never committed: `max(store) + 1`, or `--build` / `--code`.
- iOS: set `release.ios.xcconfig` to the xcconfig holding `MARKETING_VERSION` (what local Xcode builds
  show). `kit version bump` rewrites it in the same commit, and `kit release ios` / `kit doctor` fail
  if it ever differs from the TOML.
- Secrets: `kit doctor` warns about missing release secrets for each configured platform (`kit release`
  itself stops on them). `kit env check` (and `kit doctor`, as a warning) fails when GitHub lacks a name
  from `env.githubSecrets`, or a release secret when a workflow releases. Secrets a job passes to
  `mobile-distribute.yml` are checked in the environments that job runs in (its `environment` input,
  and `production` for prod and rollouts); see [Env](env.md#github-environments-and-bundles). It flags
  old names (`APPLE_*`, `FIREBASE_*`) to delete.
- Confirmation: `internal` none; `alpha`/`beta` a prompt (`--yes` skips); `prod` asks you to type `prod`
  locally (`--yes` doesn't skip) and in CI relies on the `production` environment's reviewers.
  `--yes-prod` answers the typed `prod` for that run, with or without a terminal: for scripts and
  agents. It is a flag only; no env var or config turns it on.
- `--dry-run` runs preflight and the build, never uploads or tags.
- Notes default to commit subjects since the last `<platform>/v*` tag (else the last 20); Play notes
  are clamped to 500 chars. iOS `prod` requires `--notes` (App Store What's New). `--since <ref>`
  starts the list at a tag or commit instead, for a first release in a repo that already has other
  tags (`kit release android --track internal --since release/android/1.8.0`); it conflicts with
  `--notes` and fails before any lane when the ref is not a commit.
- `--listing` (`prod` only) sends the store listing with the release: see
  [With a release](#with-a-release).

Secrets (canonical names, from `.env` or the CI job): `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_P8_BASE64`,
`MATCH_PASSWORD`, `MATCH_GIT_URL`, `MATCH_GIT_BASIC_AUTHORIZATION` (CI), `ANDROID_KEYSTORE_BASE64`,
`ANDROID_KEYSTORE_ALIAS`, `ANDROID_KEYSTORE_PASSWORD`, `PLAY_SERVICE_ACCOUNT_BASE64`, and `SENTRY_AUTH_TOKEN` for a platform that sets `sentry`: a release without
it stops before the build.
Files are decoded into a 0600 temp dir removed on exit; values are redacted from output.

The app's own build values (an api address, a crash-report DSN, store keys) are not kit secrets. Locally they sit in
`.env` beside the release secrets; Bun loads it into kit's environment and kit passes it to the build. On CI, give
`mobile-distribute.yml` the `APP_DOTENV` secret: the same lines, written to `.env` before kit runs. Declare them
in `release.buildValues` and kit checks them before it builds (see [Build values](#build-values)).

A build that reads files rendered from `.env` (an `app-env.properties`, a `google-services.json`) lists
the `kit env sync` that makes them in `release.before`: those kit commands run first among the
preflight steps (after the tree, branch, version and tool checks), once per `kit release mobile`:

```ts
release: {
  before: ['env sync app-env.properties apps/android/google-services.json']
}
```

Each entry is a kit command without the `kit` prefix, split on spaces: no quotes (config rejects them). Name the paths: a bare `env sync` validates every schema key, which a CI `.env` made of `APP_DOTENV`
alone does not hold. The files must be gitignored: a `before` step that leaves uncommitted files stops the
release (exit 4). `release promote`, `rollout` and `release.services` do not run it.

Build `APP_DOTENV` from `.env` with a bundle, and put it in the environments the release jobs run in;
`kit env push --github` then sets it with the release secrets (`'@release'` stands for them):

```ts
env: {
  githubSecrets: {
    environments: { release: ['@release', 'APP_DOTENV'], production: ['@release', 'APP_DOTENV'] },
    bundles: { APP_DOTENV: { match: '^MYAPP_(API_URL|SENTRY_DSN)=' } },
  },
}
```

When a workflow passes `APP_DOTENV` to `mobile-distribute.yml`, `kit env check` and `kit doctor` expect
it in those environments.

## Build values

`release.buildValues` names the values a release build needs and what they look like:

```ts
release: {
  buildValues: {
    ANDROID_STORE_KEY: { platforms: ['android'], match: '^goog_.+', hint: 'docs/store-key.md' },
    IOS_STORE_KEY: { platforms: ['ios'], match: '^appl_.+', hint: 'docs/store-key.md' },
    API_URL: { optional: true, match: '^https://' },
  },
}
```

`kit release ios|android|mobile` and `kit build <target> --release|--apk` check them before anything is built,
on `gradle` and `kotlin` targets, for the platforms being built (`kit build` is Android). Every problem is
listed at once, by key, with the rule and the hint:

```
✖ Missing or invalid build values for android:
    ANDROID_STORE_KEY is missing (docs/store-key.md)
    API_URL does not match ^https://
```

- A value is read from the environment (`.env`, the shell, the job env) and trimmed before the check; blank is
  missing. The build gets it untrimmed. A Gradle property (`-P`, `gradle.properties`) is not seen.
- A missing value is exit 3, like a missing release secret. When values are only invalid it is exit 4, like a
  failed preflight. A value is never printed, and declared values of 4 characters or more are masked in the
  output of the release build.
- `--skip build-values` skips the check on `kit release`, as for the built-in preflights. `kit build` has no
  `--skip`.
- `kit release --dry-run` builds, so it checks. `kit build … --dry-run` builds nothing: problems are a warning.
- Debug builds, `kit test`, `kit check` and `kit release promote` (which builds nothing) do not check.
  `kit doctor` warns (`build-values`) and never fails over them.
- With [`env.schema`](env.md), a key the schema declares must also pass its rule there, so leave `match` out
  (`API_URL: {}`) unless a release is stricter than development. Whether a release needs the key is
  decided here: a key that is optional in the schema is still required unless it is `optional` here too, and
  a schema default does not count, because the build reads the environment.

**kit can only check builds started through `kit release` and `kit build`.** An archive made in Xcode,
`./gradlew bundleRelease` and `./kotlin package` skip the check, and so do `kit gradle`, `kit kotlin`,
`kit xcode`, `kit fastlane` and `kit app build --release`. An app that is released any of those ways still needs
a check inside its build. [`release.buildConstants`](#constants-from-build-values) adds one, except for an
Android build of the Kotlin toolchain.

### Constants from build values

`release.buildConstants` turns the values into Kotlin constants, generated inside the build, so a build started
by Android Studio or Xcode has them too:

```ts
release: {
  buildValues: {
    ANDROID_STORE_KEY: { platforms: ['android'], match: '^goog_.+', constant: 'STORE_KEY' },
    IOS_STORE_KEY: { platforms: ['ios'], match: '^appl_.+', constant: 'STORE_KEY' },
    API_URL: { optional: true, match: '^https://' },
  },
  buildConstants: { package: 'com.example.app' },
}
```

| Object               | Holds                                 | Visible to       |
| -------------------- | ------------------------------------- | ---------------- |
| `BuildValues`        | values for both platforms (`API_URL`) | all code         |
| `AndroidBuildValues` | values with `platforms: ['android']`  | the Android code |
| `IosBuildValues`     | values with `platforms: ['ios']`      | the iOS code     |

Every constant is a `String`; an unset value is `""`, so a debug build compiles without any. Shared code cannot
name a platform's key: pass it in from platform code (`expect`/`actual`, or the DI graph). The objects are
`internal` unless `buildConstants.publicApi` is set. The values are readable in the shipped app: never put a
secret in `buildValues`.

A build cannot evaluate `kit.config.ts`, so `kit release build-values` writes the names and rules, never a value,
to `.kit/build-values.properties`. Commit it, and run the command again after changing `buildValues`.
`kit doctor` warns when the file is out of date (`kit doctor --fix` writes it), and a release build started
through kit stops (exit 4). In CI, `kit release build-values --check` fails over it.

The build reads each value from its environment, then from `.env` at the repo root. A changed value regenerates
the file, with Gradle's configuration cache on too.

**Gradle.** Apply `dev.jordond.kit.release` to the KMP module that uses the values: with the manifest in the
repo it generates the objects, next to `BuildConstants`. Apply it to one module only, or the same class exists
twice. On the Android app module it also checks the values before a release APK or bundle is packaged, however
the build was started.

**Kotlin toolchain.** Enable the plugin that ships in kit's npm package, on a module that has both `android` and
iOS platforms. With any other module the toolchain stops with an internal error that names neither, so
`kit doctor` looks for it. With kit in the repo root, drop the `.kit/`:

```yaml
# project.yaml
modules:
  - .kit/node_modules/@jordond/kit/toolchain/build-values
plugins:
  - ./.kit/node_modules/@jordond/kit/toolchain/build-values

# module.yaml
plugins:
  build-values: enabled
```

`./kotlin` cannot load the project until `bun install` has run. Toolchain plugins are a preview API; kit's is
tested on 0.14.1.

**What the build refuses.** An Xcode archive (`ACTION=install`) fails on a missing or invalid iOS value on both
build tools, and Gradle fails an Android release. The toolchain does not tell a plugin whether a build is a
release, so a bare `./kotlin package` still ships what it is given. These checks cover `optional` and `match`;
`env.schema` rules are checked by kit only. `kit release --skip build-values` turns them off for that release,
as does `KIT_SKIP_BUILD_VALUES=1` in the build's environment.

## A local release APK

`kit build <target> --apk` builds a release APK on this machine and uploads nothing. It runs
`<module>:assembleRelease` on a `gradle` target and `./kotlin build -m <module> -p android -v release` on a
`kotlin` target. `kit gradle <module>:assembleRelease` is the same Gradle task; `kit build <target> --apk` is
the command to use. It prints `release artifact: <path>`; `--json` adds `artifact`.

- Signing. On `kotlin`, kit signs with the upload key from `ANDROID_KEYSTORE_BASE64`, `_ALIAS` and `_PASSWORD`
  in `.env` (the key a release uses): it sets `signing` in `module.yaml` for the build and restores the file,
  also on failure or Ctrl-C. With none of the three set and signing enabled in `module.yaml`, the module signs
  with its own key; the output and `--json` (`signing: secrets|module`) say which. A `module.yaml` an earlier run left
  patched is refused: `git checkout -- <path>`. On `gradle`, kit checks nothing: the `dev.jordond.kit.release`
  plugin signs from `ANDROID_KEYSTORE_*` or `-Pkit.keystoreFile`, an app with its own or injected signing
  signs with that key, and with none the plugin fails after compile (`kit.release: no signing config…`, exit 1).
- [`release.buildValues`](#build-values) are checked first: a missing or invalid Android value stops the
  command (exit 3 or 4) with nothing built.
- No store call, tag, version bump, clean-tree or branch check; `release.preflight` and the other release
  checks do not run.
- Errors. Missing secrets (`Missing release secrets: …`, exit 3, nothing built) is `kotlin` only, when the
  module has no signing of its own. An APK that is `*-unsigned.apk` or has no signature in its content (the v2/v3
  signing block or a `META-INF` certificate) fails with exit 4. On `kotlin` an APK older than the run is not
  taken: the build must have written one.
- The version code is the build's own, never the store's: 1 with kit's Gradle plugin (pass
  `-- -Pkit.versionCode=<n>` to change it); on the toolchain its default applies unless `module.yaml` sets one.
- Gradle output under a flavour (`apk/<flavor>/release`) is not scanned. With split ABIs the newest APK is reported.
- An APK signed with the upload key cannot update a build installed from Play (Play re-signs with the app
  signing key): uninstall that first.
- With `allowDebugFallback` the plugin signs with the debug key when no keystore is given.
- Install it with `kit app install android --file <path>`, adding `--device <serial>` for a phone.

## Release secrets setup

`kit release setup android` and `kit release setup ios` put a platform's release secrets into `.env`
and, with `--github`, into GitHub Actions secrets (`gh secret set`, values on stdin). `--no-github` skips
that; with neither flag kit asks in a terminal (`--yes` answers yes) and skips elsewhere. It does not ask
when GitHub already has every secret by name and the run changes no value. Both can be
run again: values `.env` already holds are kept, so `kit release setup ios --github` only pushes them.

On GitHub a secret goes where `env.githubSecrets` puts it: every environment (or the repo level) that
lists it, `'@release'` included, with `gh secret set NAME --env ENV`. A secret the config does not
place goes to the repo level. An environment that does not exist stops the run before `.env` or a
keystore is written; kit never creates one (see [Env](env.md#github-environments-and-bundles)).
`--dry-run` shows the plan and writes nothing.

### Android

1. Creates the upload keystore with one key (alias `key0`, `--alias` to change) and a generated
   password, used for both store and key. A Kotlin toolchain repo runs `./kotlin tool generate-keystore`;
   a Gradle repo runs `keytool` (PKCS12, RSA 2048). The file goes to `~/.keystores/<name>.keystore`,
   outside the repo (`--out` to change).
2. Writes `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_ALIAS` and `ANDROID_KEYSTORE_PASSWORD` to `.env`.
3. `--play-json <file>` stores a Play service-account JSON key as `PLAY_SERVICE_ACCOUNT_BASE64`.
4. Prints the keystore path, alias and password. `.env` then holds the whole key (the keystore as
   base64, the alias and the password), so the keystore can be rebuilt from it; GitHub secrets cannot be
   read back. Keep a copy off the machine: losing both `.env` and the keystore file needs an upload-key
   reset in Play Console.

An app whose `.env` already holds an upload key keeps it; `--force` creates a new one (Play then needs
an upload-key reset). kit never overwrites a keystore file. `--json` includes the password in the document.

In a Kotlin toolchain app the command turns signing on in the app module's `module.yaml`
(`settings.android.signing`, naming `./keystore.properties`) and writes that properties file beside it
for the keystore on this machine, adding it to `.gitignore`; commit the `module.yaml` change. A build
without the properties file is unaffected, and `kit release android` points signing at its own copy,
built from the secrets, for the build. A Gradle app module must apply
`dev.jordond.kit.release`, which reads these variables: the command adds it to the `plugins { }`
block of the module's `build.gradle(.kts)` when it is missing, and says so when it cannot (no such block,
or a settings file without kit's `pluginManagement`). The plugins are documented in [Gradle plugins](gradle.md).

### iOS

Create an API key in App Store Connect (Users and Access → Integrations, App Manager access) and
download its `AuthKey_<id>.p8`; Apple offers no way to create one from a script. Then:

```sh
kit release setup ios --p8 ~/Downloads/AuthKey_ABC123DEFG.p8 --issuer-id <uuid> --match-url git@github.com:you/certs.git
```

| Secret                          | From                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| `ASC_KEY_P8_BASE64`             | `--p8 <file>`, stored as base64                                                       |
| `ASC_KEY_ID`                    | `--key-id`, else the id in the `.p8` file name                                        |
| `ASC_ISSUER_ID`                 | `--issuer-id`                                                                         |
| `MATCH_GIT_URL`                 | `--match-url`                                                                         |
| `MATCH_PASSWORD`                | asked (masked); left empty, kit generates one for a new match repo and prints it once |
| `MATCH_GIT_BASIC_AUTHORIZATION` | asked as a GitHub user and access token, stored as base64 of `user:token`; CI only    |

In a terminal kit asks for whatever a flag, `.env` or the environment does not supply (`--force` asks
again for values `.env` holds). Elsewhere a missing value is an error naming it, and the secret ones come
from the environment (`MATCH_PASSWORD=… kit release setup ios …`).

Before anything is stored, kit signs a token with the key and asks App Store Connect for the app list:
a rejected key (wrong key id, issuer id or `.p8`) stops the command. It also runs `git ls-remote` on
the match repo and warns when this machine cannot read it. `--no-verify` skips both.

Next, `kit release certs --add` creates the certificates and profiles the app is missing.

## Preflight checks

`release.preflight` lists modules run before every mobile release:

```ts
// .kit/preflight/seed.ts
import { definePreflight, KitError } from '@jordond/kit'

export default definePreflight({
  title: 'seed matches the deployed deck',
  skipFlag: 'seed-check', // kit release ios --skip seed-check
  platforms: ['ios', 'android'],
  async check(ctx, { platform, track, version }) {
    if (/* stale */ false) throw new KitError('seed is stale', 'run `kit seed pull`')
  },
})
```

[Build values](#build-values) are checked before any preflight (`--skip build-values`), for both platforms
together in `kit release mobile`. Built-in iOS preflights run next, before the modules, and each has a
`--skip` value:

- `scheme` (`--skip scheme`): fastlane reads schemes from the `.xcscheme` files on disk, and with none
  it builds the project's name instead of `release.ios.scheme`. When
  `<project>/xcshareddata/xcschemes/<scheme>.xcscheme` is missing and the project has a target of the
  scheme's name, kit writes the default scheme for that target (Debug to run, Release to archive), the
  same file the Kotlin toolchain writes on an iOS build. An existing file is never rewritten. With no
  file and no such target the release stops, naming the scheme and the file. Runs when
  `release.ios.project` is an `.xcodeproj`. `kit fastlane` writes a missing scheme the same way, and
  `kit doctor` (`ios-scheme`) fails when it can be neither found nor written.
- `xcconfig` (`--skip xcconfig`): fails when `project.pbxproj` sets a key that an `.xcconfig` beside
  `release.ios.xcconfig` also sets, because the pbxproj silently wins. Runs when `release.ios.xcconfig`
  is set and `release.ios.project` is an `.xcodeproj`. `kit doctor` reports the same check.
- `swiftpm-linkage` (`--skip swiftpm-linkage`): for KMP apps using the SwiftPM linkage package. Runs
  `./gradlew :shared:integrateLinkagePackage` in `gradle.root` with `XCODEPROJ_PATH`, prunes stale
  subpackages, and fails (after re-resolving the Xcode package graph) when git shows the linkage
  package changed, since the archive would abort on it mid-build. Enabled automatically when
  `gradle.root` is set and a `KotlinMultiplatformLinkedPackage` dir sits beside `release.ios.project`.
  Set `release.ios.swiftpmLinkage` to `false` to turn it off, or `{ dir, task }` to point at another
  package dir (repo-relative) or Gradle task.

`release.android.gates` run Gradle tasks for the listed tracks (e.g. baseline-profile verification).

### Regenerating the baseline profile in CI

`.github/workflows/baseline-profile.yml` is a reusable workflow that runs a Gradle task through
`kit gradle` on a Linux runner with KVM, then opens a pull request with the files it changed:

```yaml
on:
  schedule:
    - cron: '0 6 * * 1'
  workflow_dispatch:
jobs:
  baseline-profile:
    uses: jordond/kit/.github/workflows/baseline-profile.yml@<sha> # vX.Y.Z
    permissions:
      contents: write
      pull-requests: write
    with:
      task: ':android:generateBaselineProfile'
      paths: |
        android/src/main/baseline-prof.txt
    secrets:
      PR_TOKEN: ${{ secrets.PR_TOKEN }}
```

`paths` are pathspecs to commit, one per line; one that matches nothing fails the run. The branch
(`branch`, default `chore/baseline-profile`) is force-pushed each run and its pull request is reused while
open. No change means no pull request. The repo setting "Allow GitHub Actions to create pull requests"
must be on. `body` replaces the pull request's default body, and `labels` (comma- or newline-separated)
are added to it, to a reused pull request too; a label the repository does not have is a warning. A pull
request opened with `github.token` does not start CI, so pass `PR_TOKEN` (a token with
contents and pull-requests write access) when the profile PR needs checks.

The workflow is two jobs so the write token never meets the repo's build. `regenerate` has read-only
permissions and no token: it runs the task, stages `paths` and uploads the staged diff as a one-day patch
artifact. `pull-request` runs only when the patch is not empty. It checks out a fresh copy, applies the
patch, fails if the patch touches anything outside `paths`, commits with hooks off, and only its last step
holds the token: that step pushes to the repository's `https://github.com/` URL through a one-shot
credential helper and opens the pull request. `branch` must look like `chore/baseline-profile` (a
`<segment>/<name>` ref) and cannot be the branch the run started on or the default branch. `task` cannot
start with `-`, and `gradle-args` must be one line. Runs are grouped per repository and `branch`, so two
modules in one repo need different `branch` values.

## Store listing

`kit release metadata` keeps the store listing in the repo, in fastlane's own layouts. Both keys are
optional paths relative to the repo root:

```ts
release: {
  ios: { /* … */ metadata: 'client/fastlane/metadata' }, // deliver: <locale>/name.txt, …; screenshots in ../screenshots
  android: { /* … */ metadata: 'client/fastlane/metadata/android' }, // supply: <locale>/title.txt, <locale>/images/
},
```

| Command                                                                                 | Does                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kit release metadata pull <ios\|android> [--screenshots] [--force]`                    | Download the listing text; `--screenshots` also downloads the screenshots (Play: and the feature graphic and icon)                                                                                                                                                             |
| `kit release metadata push [ios\|android] [--all] [--screenshots] [--only-screenshots]` | Upload the listing text, to the platform named or, with none, to every platform that has `release.<platform>.metadata`; `--screenshots` (or `--all`) also replaces the screenshots (Play: and the feature graphic and icon); `--only-screenshots` sends the images and no text |

- `push` never uploads a binary, submits for review, or changes a rollout or phased release. It asks
  before changing the public listing (`--yes` skips); `--dry-run` prints the files it would send and
  runs nothing.
- `push` with no platform does iOS, then Android, in one run: both are checked before anything is
  uploaded (a file one store would refuse stops both), one confirmation covers both, and a lane that
  fails does not stop the other store's push (the run exits 1). `--json` is then
  `{ action, dryRun, ok, platforms: [ … ] }` with one entry per platform in the single-platform
  shape. `kit release metadata push --all` is the whole listing, text and screenshots, on both stores.
- `pull` stops when what it would write has uncommitted changes (the text; with `--screenshots` the
  screenshots too); `--force` overwrites them. Without `--screenshots` local screenshots are left alone.
- iOS `review_information/` (the App Review contact and the demo account's user and password, which
  deliver writes as plaintext) never stays in the repo: `pull` removes it, and `push` neither lists nor
  uploads it. Edit those fields in App Store Connect.
- Only the store key is needed: `ASC_*` for iOS, `PLAY_SERVICE_ACCOUNT_BASE64` for Android.
- iOS edits the version being prepared in App Store Connect; with none, `push` fails at once: create
  the next version there, or send the listing with the release (`kit release ios --track prod
  --listing`). Android needs a release on some Play track, and `changelogs/` is never sent:
  `kit release android` writes those.
- A missing key or directory is a usage error (exit 2) naming `release.<platform>.metadata`.

### With a release

App Store Connect takes a listing change only on the version being prepared, and takes none once
that version is in review. `kit release ios --track prod` creates the version and submits it in one
upload, so a `push` before it finds no version and a `push` after it is too late. `--listing` sends
the listing in that same upload, before the submission:

```sh
kit release ios --track prod --notes "Bug fixes" --listing
kit release promote ios --from beta --to prod --notes "Bug fixes" --listing
kit release android --track prod --listing
```

- It sends the text in `release.<platform>.metadata`, and the screenshots when the repo has any
  (Play: and the feature graphic and icon). Screenshots replace the store's, as in `push --screenshots`.
  With none in the repo, the store keeps its own.
- The files are checked before the build, with the checks of `push`, and listed above the
  confirmation. An image the store would refuse stops the release before anything is built.
- iOS: What's New for `en-US` is `--notes`, whatever `en-US/release_notes.txt` holds. Every other
  locale sends its own `release_notes.txt`: write those before the release, since App Store Connect
  wants What's New in each locale of an update. `review_information/` is never sent.
- iOS: the listing goes up before the build. If a screenshot fails, nothing is submitted, and the
  version being prepared keeps the text and the screenshots that did go up: fix the file and release again.
- Android: Play takes a listing at any time, so the listing goes up on its own once the build is in.
  If that push fails, kit warns and the release stands: run `kit release metadata push android`,
  with `--screenshots` when the repo has images.
- `--listing` on any other track is a usage error (exit 2): the listing is public whatever the track.
- `--json` adds `listing` (`dir`, `screenshots`, `files`, `images`, `warnings`) to the document. A
  promotion on Android adds `listingPushed`; a release reports the push under `post`.
- In the reusable workflow, set the `listing` input.

### Screenshots

`kit release metadata push <ios|android> --screenshots` uploads the listing text and the images.
`--only-screenshots` uploads the images alone: no text is sent, none has to exist in the repo, and the
store keeps the text it has. Use it after `kit shots export`.

One thing is still added on iOS: deliver creates a version localization for every local screenshot
locale the version being prepared lacks. `--only-screenshots` with a new `fr-FR/` directory adds a
fr-FR locale to that version with no text in it; fill it in App Store Connect or with a text push
before submitting.

```sh
kit release metadata push --all --dry-run                    # both stores, text and images: check, upload nothing
kit release metadata push --all                              # both stores, text and images
kit release metadata push ios --only-screenshots --dry-run   # check the images, upload nothing
kit release metadata push ios --only-screenshots
kit release metadata push android --screenshots --yes
```

kit finds the images the way fastlane does, so what it checks, lists and counts is what goes up:

| Store                | Uploaded                                                                                                                                                                                                                          | Not uploaded                                                                                                                                                                                                              |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App Store (deliver)  | The `.png`, `.jpg` and `.jpeg` files directly in `screenshots/<locale>/`, and in `screenshots/appleTV/<locale>/` and `screenshots/iMessage/<locale>/`                                                                             | Files at the root of `screenshots/`, in deeper directories, and in `fonts/`, `android/` and `review_information/`. In a locale directory with a `*_framed` file, every file whose path names neither "framed" nor "watch" |
| Google Play (supply) | `<locale>/images/featureGraphic.<ext>`, `icon.<ext>` and `tvBanner.<ext>`, and the files directly in `<locale>/images/phoneScreenshots/`, `sevenInchScreenshots/`, `tenInchScreenshots/`, `tvScreenshots/` and `wearScreenshots/` | Any other file or directory under `<locale>/images/`                                                                                                                                                                      |

Every other directory in `screenshots/` must be named after an App Store locale, in any case. The
names are deliver's list in the pinned fastlane: `ar-SA`, `bn-BD`, `ca`, `cs`, `da`, `de-DE`, `el`,
`en-AU`, `en-CA`, `en-GB`, `en-US`, `es-ES`, `es-MX`, `fi`, `fr-CA`, `fr-FR`, `gu-IN`, `he`, `hi`, `hr`,
`hu`, `id`, `it`, `ja`, `kn-IN`, `ko`, `ml-IN`, `mr-IN`, `ms`, `nl-NL`, `no`, `or-IN`, `pa-IN`, `pl`,
`pt-BR`, `pt-PT`, `ro`, `ru`, `sk`, `sl-SI`, `sv`, `ta-IN`, `te-IN`, `th`, `tr`, `uk`, `ur-PK`, `vi`,
`zh-Hans`, `zh-Hant`. Two layouts stop the push with exit 4, because deliver would fail on them, the
second one after deleting the store's screenshots:

- a directory with another name, such as `screenshots/en/`;
- `screenshots/default/`, or `default`, `appleTV` or `iMessage` inside `appleTV/` or `iMessage/`,
  when it holds an image: deliver reads its files with no locale. Without one it is left alone.

An image push also stops with exit 4 when the absolute path of the screenshots directory (iOS) or
the metadata directory (Android) contains one of `[ ] { } * ? \`: fastlane cannot read such a path.
deliver and supply find the images with a glob, read these characters as a pattern, upload nothing
and report success. Of several files for one Play image type (`icon.png` beside `icon.jpg`) supply
uploads the last of `png`, `jpg`, `jpeg`, and that one is the file kit checks.

Before the confirmation (and in `--dry-run`) kit reads every image it is about to upload. If the store
would refuse any of them, the push stops with exit 4 and lists each file with its reason; nothing is
uploaded and kit never rewrites the files. A directory or a dangling link with an image name is listed
too: fastlane would still try to upload it.

| Store                   | Rule                                                                                                                                                                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Both                    | The file is a PNG or JPEG and its content matches its extension; no alpha channel                                                                                                                                             |
| App Store               | The pixel size is one App Store Connect takes; at most 10 screenshots per locale and display type. A file in `iMessage/<locale>/` is an iMessage display type: its own count, and no Mac, Watch, Apple TV or Vision Pro sizes |
| Google Play screenshots | Each side 320 to 3840 px; the long side at most twice the short side; at most 8 per type and locale. Fewer than 2 phone screenshots is a warning                                                                              |
| Google Play images      | `featureGraphic` is exactly 1024x500 and `tvBanner` exactly 1280x720, both with no alpha; `icon` is 512x512 and at most 1024 KB (alpha allowed)                                                                               |

The confirmation shows, per locale and class, how many images go up and at what size. With `--json`
the document carries `files` (what goes up), `images` (`file`, `locale`, `class`, `width`, `height`
for each image that could be read), `problems` (what stopped the push) and `warnings` (what did not,
such as a single Play phone screenshot); the last three are empty arrays on a text-only push.

**An iOS screenshot push replaces whole locales.** For each locale that has local screenshots, every
screenshot set of that locale is deleted from the App Store before the new ones upload, including
sets you have no local files for: a locale with only iPhone screenshots in the repo loses its iPad
set. The confirmation names the locales ("replaces every screenshot set of: en-US, fr-FR"). Google
Play replaces only the screenshot types that have local files, and applies the change in one commit.

## CI

`.github/workflows/mobile-distribute.yml` is a reusable workflow. Pin it by SHA and pass named secrets:

```yaml
on:
  workflow_dispatch:
    inputs:
      track: { type: choice, options: [internal, alpha, beta, prod], default: internal }
jobs:
  ios:
    uses: jordond/kit/.github/workflows/mobile-distribute.yml@<sha> # vX.Y.Z
    permissions: { contents: write }
    with:
      platform: ios
      track: ${{ inputs.track }}
    secrets:
      ASC_KEY_ID: ${{ secrets.ASC_KEY_ID }}
      ASC_ISSUER_ID: ${{ secrets.ASC_ISSUER_ID }}
      ASC_KEY_P8_BASE64: ${{ secrets.ASC_KEY_P8_BASE64 }}
      MATCH_PASSWORD: ${{ secrets.MATCH_PASSWORD }}
      MATCH_GIT_URL: ${{ secrets.MATCH_GIT_URL }}
      MATCH_GIT_BASIC_AUTHORIZATION: ${{ secrets.MATCH_GIT_BASIC_AUTHORIZATION }}
      SENTRY_AUTH_TOKEN: ${{ secrets.SENTRY_AUTH_TOKEN }}
      APP_DOTENV: ${{ secrets.APP_DOTENV }} # optional: the app's own build values
```

`platform: mobile` releases both platforms in one macOS job: `kit release mobile --track <track>`. Both
preflights run before either build, an Android failure stops iOS, and a prod release needs one
`production` approval. It is release only (`promote` and `rollout` are rejected) and takes no `build`,
since one number cannot name two stores' builds. The Android build is billed at macOS rates and uses the
runner's `ANDROID_HOME` (a custom `runs-on` needs the Android SDK). Its concurrency group is `mobile`, so
it does not serialize against a concurrent ios or android run on the same track. A `mobile` run and an
`ios` or `android` run at the same time can both take the same next build number, so do not dispatch
both. For cheaper Android
minutes, call the workflow twice in one dispatch instead: an `android` job on Linux, then an `ios` job
with `needs: android`.

The same workflow promotes and changes rollouts through `operation` (default `release`):

| `operation` | Runs                                                        | Inputs                                                                                                    |
| ----------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `release`   | `kit release <platform> --track <track>`                    | `track`, `build`, `notes`, `rollout`, `draft`, `listing`, `skip`                                          |
| `promote`   | `kit release promote <platform> --from <from> --to <track>` | `from`, `track` (the destination), `build`, `app-version`, `notes`, `rollout`, `draft`, `listing`, `skip` |
| `rollout`   | `kit release rollout <platform> --<rollout-action>`         | `rollout-action` (`percent`, `halt`, `resume`, `complete`), `percent`, `build`                            |

```yaml
promote:
  uses: jordond/kit/.github/workflows/mobile-distribute.yml@<sha> # vX.Y.Z
  permissions: { contents: write }
  with: { operation: promote, platform: android, from: beta, track: prod }
  secrets:
    PLAY_SERVICE_ACCOUNT_BASE64: ${{ secrets.PLAY_SERVICE_ACCOUNT_BASE64 }}
```

The job runs in the `production` environment for a release or promote to `prod` and for every
rollout, so its required reviewers approve whatever widens production. That is the gate kit relies on
when it skips the typed `prod` confirmation on GitHub Actions: run `kit release promote --to prod` and
`kit release rollout` in CI through this workflow, or from a job that sets `environment: production`.

Every other run (internal, alpha and beta releases, a promote to beta) has no environment unless the
caller names one with `environment`. Name one to keep the release secrets out of repo-level secrets:

```yaml
with:
  platform: ios
  track: ${{ inputs.track }}
  environment: release
```

The caller names every release secret under `secrets:` wherever the values are kept, also when all of
them are in `release` and `production` and none is at the repo level. The job in the reusable workflow
gets an environment's secret only under a name the caller passes. The caller job has no environment, so
`${{ secrets.ASC_KEY_ID }}` is empty there; the environment's secret of the same name replaces that
empty value in the job that runs in the environment. A name left out of `secrets:` stays empty, and the
release stops with `Missing release secrets: …`. A caller with no `secrets:` block gets none of them.

`kit env check` and `kit doctor` read the caller for this: a release secret of a platform the job can
release that is not named under `secrets:` is reported as not passed to `mobile-distribute.yml`.
`secrets: inherit` counts as naming all of them, but kit's workflow has not been run that way with
secrets kept only in environments; name them.
