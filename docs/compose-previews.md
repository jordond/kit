# Compose previews

`kit preview <app target>` renders the `@Preview` functions of a `gradle` or `kotlin` target to PNG files,
with no emulator or phone. It drives the [Android CLI](https://developer.android.com/tools/agents/android-cli)
(`android preview`), which draws with the same renderer as Android Studio.

```sh
kit preview client --list                    # names only
kit preview client HistoryScreen.kt          # the previews of one file (a path, or just its name)
kit preview client paywall onboarding        # every preview with either word in its full name
kit preview client --changed                 # previews in files this branch changed
kit preview client HistoryScreen.kt --tree   # and each screen as text
kit preview client                           # all of them
```

The image paths go to stdout, one per line; `--json` prints the results as one document. Images land in
`build/kit-preview/images` under the native root, or in `--out <dir>`. kit empties that directory first, and
refuses one with files it did not write. Arguments after `--` reach Gradle.

A preview that throws makes the command exit 1, with its error; the others are still rendered. A warning
naming an `android/…` class means the renderer lacks that class (a focused text field asks for one): the
image is drawn and the run passes.

## What it needs

- The Android CLI `1.1.17205650` or newer on PATH (`android update`).
- An Android application module, from `app.android.module` or `release.android.module`. Previews in the
  modules it depends on are found, `commonMain` included.
- Compose `ui-tooling` in the debug build. For a Gradle app kit adds it for the run when the app does not
  declare it. A Kotlin toolchain app declares `- $compose.uiTooling` itself.

For a Kotlin toolchain app kit first builds the debug APK, then reads the Gradle project the toolchain
packages it with. Nothing is written outside `build/`.

## The tree

`--tree` writes a `.txt` beside each image: one line per element that has text, a role, an action or a test
tag, with its position and size in dp and the source line that calls it. The Android CLI's own JSON is
hundreds of kilobytes a screen; this is a few. `--tree --no-image` skips the images.

## Before and after

```sh
kit preview client --out /tmp/before
# edit
kit preview client --compare /tmp/before
```

`--compare` prints only the images that changed or are new. It renders the changed ones a second time in a
new renderer process and leaves out those that differ again, such as an animation or a random tilt: they
say nothing about the edit. The exit code does not depend on the differences.

## What it does not cover

A preview draws the state it is given, on Android. Navigation, real data, permissions, gestures and
anything on iOS still need a device or simulator ([Devices](devices.md)).
