# Kotlin toolchain

Apps built with the [JetBrains Kotlin Toolchain](https://kotlin-toolchain.org/latest/) (formerly Amper)
have a `kotlin` wrapper, `project.yaml` and one `module.yaml` per module instead of Gradle.
[`kit init --template toolchain`](scaffolding.md#new-repos) sets all of this up. By hand: install kit in
[`.kit/`](install.md#install-dir-the-root-or-kit), set `toolchain.root` in place of `gradle` (they are exclusive)
and use the `kotlin` target kind:

```ts
export default defineConfig({
  name: 'bekindrewind',
  toolchain: { root: '.' },
  versions: { file: 'libs.versions.toml', keys: { ios: 'app-ios-version', android: 'app-android-version' } },
  targets: {
    app: { kind: 'kotlin', dir: '.', lint: 'ktlint', format: 'ktlint -F', dev: './kotlin run -m desktopApp' },
  },
  release: {
    android: { packageName: 'app.bekindrewind', module: 'androidApp' },
    ios: {
      bundleIds: ['app.bekindrewind'],
      project: 'iosApp/module.xcodeproj',
      scheme: 'app',
      output: 'App.ipa',
    },
  },
})
```

|                           | Gradle                            | Kotlin toolchain                                                                                                                                                                                               |
| ------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kit test` / `kit build`  | `./gradlew test` / `build`        | `./kotlin test` / `build`                                                                                                                                                                                      |
| `kit lint` / `kit format` | `spotlessCheck` / `spotlessApply` | `ktlint` / `ktlint -F` over `**/*.kt` and `**/*.kts`, skipping `build/` and git-ignored paths                                                                                                                  |
| `kit test -m core -p jvm` | `:core:jvmTest`                   | `./kotlin test -m core -p jvm`                                                                                                                                                                                 |
| `kit build <t> --release` | `<project path>:bundleRelease`    | `./kotlin package -m <module name>` (AAB only)                                                                                                                                                                 |
| `kit build <t> --apk`     | `<project path>:assembleRelease`  | `./kotlin build -m <module name> -p android -v release` (signed, local)                                                                                                                                        |
| passthrough               | `kit gradle …`                    | `kit kotlin …`                                                                                                                                                                                                 |
| `kit init`                | `gradle.init` tasks               | `toolchain.init` (default `./kotlin --version`, which downloads the toolchain)                                                                                                                                 |
| `kit doctor`              | java, Android SDK, catalog keys   | the wrapper and its pinned `kotlin_cli_version`, and ktlint; no java or SDK needed                                                                                                                             |
| `kit deps`                | npm packages only                 | npm packages per directory, and a listing of the catalog, `module.yaml` and wrapper versions: see [Dependencies](deps.md); the `renovate/kotlin-toolchain` preset moves the wrapper and `module.yaml` versions |

`kit build` and `kit test` take the toolchain's own `-m, --module` and `-p, --platform`, both repeatable, so
there is no reason to call the wrapper directly: see [Modules and platforms](CONFIG.md#modules-and-platforms).
[Coding agents](agents.md) covers telling an agent so.

**Unsigned simulator compiles in CI.** With `CI` set to `true` or `1`, `kit build -p iosSimulatorArm64` (any
`-p` that is only iOS simulator platforms) on a `kotlin` target sets `XCODE_XCCONFIG_FILE` for that command to a
temporary xcconfig containing `CODE_SIGNING_ALLOWED = NO`, after an `#include` of the xcconfig the environment
already named. A runner has no signing identity, and an Xcode project on Automatic signing with entitlements
cannot sign without one. A repo's own CI step that writes `CODE_SIGNING_ALLOWED = NO` into an xcconfig and exports
it before `kit build app -p iosSimulatorArm64` is therefore unnecessary. A heap line
in that same xcconfig stays the repo's: kit does not set them, and an xcconfig you export is still
included. Only `kit build` does this: `kit app build` and `kit qa` run the app, which needs its entitlements.

The toolchain (0.13.0) does not count the app module's `res/`, `assets/`, `jniLibs/`, `src/AndroidManifest.xml`
or `proguard-rules.pro` as inputs of the APK task (`buildAndroid<Variant>`). It reruns only when compiled code
changes, so an edit to just those files reports success and keeps the old APK. `kit build`,
`kit app build android` and `kit app run android` check for this: when one of those files is newer than the
task's last run, they delete its state under `build/incremental.state/` so the toolchain runs it again.
A bare `./kotlin build` or `kit kotlin build` does not. Release bundles (`bundleAndroid`) are not affected.

The toolchain has no linter, so `kotlin` targets use the standalone `ktlint` binary: pin it in `mise.toml`
(`ktlint = "1.8.0"`) and style it with `.editorconfig`. `kit lint --staged --fix` passes only the staged
Kotlin files. Override with `lint:` / `format:` on the target, or `false` to turn one off.

`release.android.module` is the app module's directory relative to `toolchain.root`: `androidApp`, or
`mobile/android` when the modules live under another directory, at any depth. The toolchain names a module
after its directory's basename, so kit reads `mobile/android/module.yaml` and passes `-m android`; it looks
for build output under `build/tasks/_android_*`. `app.ios.module` works the same way and defaults to the
directory holding the Xcode project. See [Modules](CONFIG.md#modules) for stating the name yourself.

`kit release android` runs `./kotlin package -m <module name>`. The toolchain takes no build
properties, so kit writes `versionName`, `versionCode` and `signing` (a `keystore.properties` in kit's
0600 temp dir, built from the `ANDROID_KEYSTORE_*` secrets) into the module's `module.yaml` for the build and
restores the file afterwards, also on failure or Ctrl-C. `kit build <target> --apk` makes the same temporary `signing` edit (and no other) for a local signed APK. `kit release setup android` commits
`signing` with `propertiesFile: ./keystore.properties` and writes that file for the local keystore. `release.android.gates` tasks are `./kotlin`
arguments (`test -m shared`). `kit version bump` also rewrites `settings.android.versionName` in the app's
`module.yaml`, and releases and `kit doctor` fail if it differs from the TOML. There is no `BuildConstants.IS_INTERNAL`:
it comes from kit's Gradle plugin. Public values from the environment do become constants on both build tools: see
[Constants from build values](releases.md#constants-from-build-values).

`kit release ios` is the same as for Gradle apps: the Xcode project's "Build Kotlin" phase runs the toolchain.
Give the Release configuration manual signing with the match profiles, a `DEVELOPMENT_TEAM`, and
`MARKETING_VERSION` in `release.ios.xcconfig`.

The toolchain builds with `xcodebuild -scheme app` and writes `xcshareddata/xcschemes/app.xcscheme` when
there is none, so the schemes folder can stay out of git (Android Studio's Kotlin Multiplatform plugin
deletes the file when it opens the project). A release starts with fastlane, not a toolchain build, so on a
fresh checkout `kit release ios` writes that same default scheme first: see the `scheme`
[preflight](releases.md#preflight-checks).

The toolchain writes the file only when the folder has no scheme at all. A scheme under another name left
there (a renamed copy such as `ios.xcscheme`) makes every iOS build fail with
`The project named "module" does not contain a scheme named "app"`. `kit doctor` warns about it
(`ios-scheme`) and names the file: rename it to `app.xcscheme` or delete it.
