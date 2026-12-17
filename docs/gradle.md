# Gradle convention plugins

kit ships Gradle plugins (`dev.jordond.kit.*`) for the build logic apps otherwise hand-write: SDK levels,
release signing, BuildInfo, lint, KMP targets. `kit init` wires them; this page is for adopting them in a
build that already exists.

## Settings

Put this in `settings.gradle.kts`. It resolves the plugins from the npm package's file Maven repo and pins
every `dev.jordond.kit.*` id to the installed kit version, so module build files need no version.
`KIT_GRADLE_DEV=~/dev/kit/gradle` makes the build `includeBuild` a kit checkout instead (kit's dev loop).

```kotlin
pluginManagement {
    // Walk up from the Gradle root to the repo's node_modules (works for apps/client and repo-root builds).
    val kit = generateSequence(settingsDir) { it.parentFile }
        .map { it.resolve("node_modules/@jordond/kit") }
        .firstOrNull { it.resolve("package.json").isFile }
        ?: error("kit not installed: run `bun install` at the repo root")
    val kitVersion = (groovy.json.JsonSlurper().parse(kit.resolve("package.json")) as Map<*, *>)["version"] as String

    System.getenv("KIT_GRADLE_DEV")?.let { includeBuild(it) }       // kit dev loop: use a kit checkout's gradle/
    repositories {
        exclusiveContent {
            forRepository { maven(kit.resolve("gradle/maven")) }
            filter { includeGroupAndSubgroups("dev.jordond.kit") }
        }
        gradlePluginPortal(); google(); mavenCentral()
    }
    resolutionStrategy.eachPlugin {
        if (requested.id.id.startsWith("dev.jordond.kit")) useVersion(kitVersion)
    }
}
plugins { id("dev.jordond.kit.settings") }
```

## Plugin ids

| Id                                    | Apply to                                                     | Does                                                                                                                                                                                                                                                              |
| ------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev.jordond.kit.settings`            | `settings.gradle.kts`                                        | `TYPESAFE_PROJECT_ACCESSORS`; the foojay resolver if it is on the settings classpath; Google (filtered to androidx/com.android/com.google) + Maven Central dependency repos                                                                                       |
| `dev.jordond.kit.release`             | Android app module and/or the shared KMP module              | App: versionName/versionCode from `-Pkit.*`, release signing, fails an unsigned release build. KMP and Kotlin/JVM: generates `BuildConstants`                                                                                                                     |
| `dev.jordond.kit.lint`                | root `build.gradle.kts`, once                                | spotless + ktlint on every subproject: kotlin (`src/**/*.kt`), kotlinGradle (`*.gradle.kts`), xml (`src/**/*.xml`); root scripts opt in; ktlint reads the nearest `.editorconfig` at or above the Gradle root                                                     |
| `dev.jordond.kit.kmp.library`         | shared KMP modules                                           | KMP, default hierarchy, shared opt-ins, `-Xexpect-actual-classes`, `-Xexport-kdoc` on native; targets via `kit { targets { } }`; Android through `com.android.kotlin.multiplatform.library` with namespace `<app-name>.<module path>` (`:core:api` → `.core.api`) |
| `dev.jordond.kit.compose`             | KMP modules using Compose                                    | Compose compiler + Compose Multiplatform plugins; runtime, foundation, ui (+ components-resources) at the Compose plugin's version; Compose opt-ins                                                                                                               |
| `dev.jordond.kit.android.application` | Android app module                                           | SDK levels, Java target, packaging excludes, release minify + shrink + default proguard (+ `proguard-rules.pro` if present), Compose build feature when the Compose compiler is applied; namespace/applicationId defaults                                         |
| `dev.jordond.kit.android.baseline`    | app module (consumer) / `com.android.test` module (producer) | Consumer: androidx.baselineprofile, `dexLayoutOptimization`, producer dependency, debug signing for `nonMinifiedRelease`/`benchmarkRelease`, `verifyBaselineProfile` + `writeBaselineProfileStamp`. Producer: SDKs, runner, managed device                        |
| `dev.jordond.kit.jvm.app`             | JVM server / CLI modules                                     | Kotlin JVM with a Java toolchain of `app-jvm-target` (or `kit { jvmTarget }`); optional `application`                                                                                                                                                             |

Module build files need no version: the settings snippet's `eachPlugin.useVersion` pins every
`dev.jordond.kit.*` id to the npm version.

## Required catalog keys (`gradle/libs.versions.toml`, `[versions]`)

Read through `VersionCatalogsExtension.named("libs")`. A missing key fails the build and names the key.

| Key                       | Used by                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| `app-android-sdk-compile` | kmp.library (`android()`), android.application, android.baseline producer                   |
| `app-android-sdk-target`  | android.application, android.baseline producer                                              |
| `app-android-sdk-min`     | kmp.library (`android()`), android.application, android.baseline producer                   |
| `app-jvm-target`          | kmp.library (`android()`, `jvm()`), android.application, android.baseline producer, jvm.app |
| `app-android-version`     | release (versionName and BuildInfo when `-Pkit.versionName` is absent)                      |
| `app-ios-version`         | read by kit's CLI and Xcode, not by Gradle                                                  |

Optional: `app-android-sdk-compileMinor` (an integer: sets the minor API level of compileSdk, e.g. `compileSdk = release(37) { minorApiLevel = 1 }`, in android.application, the android.baseline producer and `targets { android() }`), `app-name` (default namespace `<app-name>.<module path>`, applicationId, BuildInfo package
`<app-name>.core.platform`), `ktlint` (lint), `desugar-jdk-libs` (android.application).

## `kit { }` options

| Option                                                        | Plugin                    | Default                                                                                                                         |
| ------------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `allowDebugFallback = true`                                   | release                   | `false`: an unsigned release build fails                                                                                        |
| `buildInfo { packageName; className; publicApi; versionKey }` | release (KMP, Kotlin/JVM) | `<app-name>.core.platform`, `BuildConstants`, `false` (internal); no version key                                                |
| `targets { android(); ios(); jvm(); js(browser, nodejs) }`    | kmp.library               | none: declare them; `js()` is browser only, `js(nodejs = true)` adds Node.js, `js(browser = false, nodejs = true)` is Node only |
| `ios { frameworkName = "Shared"; isStatic = true }`           | kmp.library               | module name capitalised, static                                                                                                 |
| `explicitApi = true`                                          | kmp.library               | `false`                                                                                                                         |
| `optIns.add("…")`                                             | kmp.library               | kit's shared set                                                                                                                |
| `resources = false`                                           | compose                   | `true` (adds components-resources)                                                                                              |
| `hotReload = true`                                            | compose                   | `false`; applies `org.jetbrains.compose.hot-reload`                                                                             |
| `applicationId`, `namespace`                                  | android.application       | namespace = `app-name`; applicationId = namespace                                                                               |
| `desugaring = true`                                           | android.application       | `false`                                                                                                                         |
| `packagingExcludes.add("…")`                                  | android.application       | `/META-INF/{AL2.0,LGPL2.1}` only                                                                                                |
| `producer = ":android:baseline"`                              | android.baseline          | none                                                                                                                            |
| `baselineContract.from(…)`, `baselineStamp = file(…)`         | android.baseline          | empty; `<producer dir>/baseline-profile.stamp`                                                                                  |
| `device = "Pixel 6"`, `deviceApi = 34`                        | android.baseline          | Pixel 6, API 34, AOSP image (`pixel6Api34`)                                                                                     |
| `ktlintVersion`, `excludes.add("…")`                          | lint (root)               | catalog `ktlint`, else 1.8.0; none                                                                                              |
| `lintRootScripts = true`                                      | lint (root)               | `false`: subprojects only                                                                                                       |
| `jvmTarget = 25`, `application("pkg.MainKt")`                 | jvm.app                   | catalog `app-jvm-target`; library                                                                                               |

List options are Gradle `ListProperty`s: use `.add(…)` / `.addAll(…)` (`+=` does not compile in the Kotlin DSL).

**Android targets in `kmp.library`:** keep `alias(libs.plugins.android.kotlin.multiplatform.library)` in the
module's `plugins { }`. kit's `targets { android() }` configures it (namespace, SDKs, JVM target), but a
plugin applied from the script body comes too late for Gradle to generate the Kotlin DSL accessors
(`kotlin { android { withHostTest { } } }`, `androidRuntimeClasspath`). Without the alias, `android()`
applies it itself, which is fine for modules that don't configure the target further.

Settings: `kit { extraRepos { ivy(…) { … } } }` appends to `dependencyResolutionManagement`.

## The `release` contract (PLAN §13.4)

- `versionName` = `-Pkit.versionName` ?: catalog `app-android-version`. `versionCode` = `-Pkit.versionCode` ?: `1`.
  The values set in `android { defaultConfig { } }` are overridden (policy B retires `app-android-code`).
  A local build is therefore code 1: installing it over a store build fails with
  `INSTALL_FAILED_VERSION_DOWNGRADE`. Uninstall first, or give debug its own app with
  `buildTypes { debug { applicationIdSuffix = ".debug" } }`.
- Signing: `-Pkit.keystoreFile=<path>`, or `ANDROID_KEYSTORE_BASE64`, plus `ANDROID_KEYSTORE_ALIAS` and
  `ANDROID_KEYSTORE_PASSWORD` (the key password is the store password). The `kitReleaseSigning` task
  decodes the base64 into `build/kit/signing/release.jks` (0600) right before the release variant's
  packaging and signing tasks, and deletes it when the build finishes. Nothing is written under `.gradle/`.
  - On AGP 9.4+ the signing config is handed to AGP lazily (`SigningConfig.from(Provider)`), so no secret
    is read at configuration time and a release reuses the configuration cache.
  - **AGP < 9.4** has no lazy signing API. There the keystore path, alias and password are read when the
    DSL is finalized, so they are configuration-cache inputs: every release whose signing values differ
    from the last build reconfigures (seconds, not a rebuild). They are stored in Gradle's encrypted
    configuration cache, never in plain text. The decode still runs in the task.
  - A signing config the module sets on the `release` build type itself is left alone, and so is Android
    Studio's "Generate Signed Bundle / APK" (`-Pandroid.injected.signing.*`).
- Without signing, a release build fails with
  `kit.release: no signing config; set ANDROID_KEYSTORE_* or pass -Pkit.keystoreFile`, unless
  `kit { allowDebugFallback = true }`, which signs with AGP's own `debug` signing config (AGP creates
  the debug keystore if it is missing; with the fallback on, signing resolves at configuration time on
  every AGP version). A keystore path or base64 without alias or password fails naming
  the missing variables. Debug builds, lint and unit tests never need signing.
- BuildInfo (`kitGenerateBuildInfo`, in commonMain of a KMP module, main of a Kotlin/JVM module):
  - `VERSION_NAME` = Xcode `MARKETING_VERSION` ?: `-Pkit.versionName` ?: `app-android-version`
  - `VERSION_CODE` = Xcode `CURRENT_PROJECT_VERSION` ?: `-Pkit.versionCode` ?: `1`
  - `IS_INTERNAL` = `-Pkit.internal` ?: env `KIT_INTERNAL` (`true`/`1`) ?: `false`
  - `GIT_SHA` = `git rev-parse --short HEAD` ?: `unknown`
  - No `-dev` suffix.
  - `kit { buildInfo { versionKey = "api-server-version" } }` makes `VERSION_NAME` that catalog version only
    (Xcode `MARKETING_VERSION` and `-Pkit.versionName` are ignored: they carry the app's store version), for a
    module versioned on its own, such as a server or worker. `VERSION_CODE` is unchanged. A missing key fails
    naming it, and `app-android-version` is not required then.
  - On a Kotlin/JVM module (`org.jetbrains.kotlin.jvm`) `dev.jordond.kit.release` only generates BuildInfo,
    into `build/generated/kit/buildinfo/main/kotlin`. The constant names are fixed (`VERSION_NAME`,
    `VERSION_CODE`, `IS_INTERNAL`, `GIT_SHA`).
- Build values: with `release.buildConstants` in kit.config.ts, the KMP module also gets `BuildValues`,
  `AndroidBuildValues` and `IosBuildValues`, and the Android app's release packaging checks the values
  (`kitCheckBuildValues`). See [Constants from build values](releases.md#constants-from-build-values).

## Adopting `lint`

By default `lint` keeps the scope brewd and WhaleSay lint today: each subproject's sources, xml and
`*.gradle.kts`. `kit { lintRootScripts = true }` in the root build also covers the root
`build.gradle.kts` and `settings.gradle.kts`. The first run after turning it on will likely flag
them, so run `kit format` once and commit the result.

## Replacing hand-written build logic

| Hand-written                        | Plugin                                                                                 |
| ----------------------------------- | -------------------------------------------------------------------------------------- |
| spotless `subprojects {}`           | `kit.lint`                                                                             |
| `android {}` SDK, proguard, compose | `kit.android.application`                                                              |
| `Version.kt` / `AppVersion` task    | `kit.release` + `buildInfo {}` (rename `Version.NAME` to `VERSION_NAME` at call sites) |
| baseline stamp and verify tasks     | `kit.android.baseline`                                                                 |
| KMP target helpers                  | `kit.kmp.library`                                                                      |
