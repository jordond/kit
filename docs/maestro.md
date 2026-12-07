# Maestro: QA and screenshots

The repo writes [Maestro](https://maestro.dev) flows; kit does the rest: device, build, install,
status bar, fixture, the runs, and collecting the screenshots.

```sh
kit qa ios                      # build, install, load the fixture, run the smoke flows
kit qa android --device emulator-5554 --junit report.xml
kit qa ios --no-build --tags smoke,settings
kit shots ios                   # 9:41 status bar, fixture, flows, PNGs copied out
kit shots ipad --full           # the shots-full suite
kit fixture load ios portland   # replay app state onto the device
kit fixture dump android portland
kit maestro studio              # the Maestro CLI itself
```

```ts
maestro: {
  dir: 'apps/client/maestro',            // config.yaml and the flows
  version: '2.12.1',                      // kit doctor compares it; CI installs it
  devices: { ios: 'iPhone 17 Pro Max' }, // optional: what to boot when nothing is running
  suites: {
    qa: { tags: ['smoke'], fixture: 'portland' },
    shots: { tags: ['appstore'], fixture: 'portland', screenshots: 'brand/screenshots' },
    'shots-full': { extends: 'shots', stages: [['appstore', 'appstore-full'], ['appstore-onboarding']] },
  },
},
fixtures: {
  dir: 'apps/client/fixtures',           // one dir per fixture
  files: [
    { from: 'app_database.db', ios: 'Documents/databases/', android: 'databases/', sqlite: true },
    { from: 'entry_photos/', ios: 'Documents/entry_photos/', android: 'files/entry_photos/' },
  ],
  clear: { ios: ['Library/Caches'], android: ['cache', 'code_cache'] },
  prepare: 'apps/client/fixtures/rebase.sh',
},
```

**Suites.** `kit qa` runs the `qa` suite (default: tags `smoke`), `kit shots` the `shots` suite (default:
tags `screenshots`, status bar pinned, PNGs to `<maestro.dir>/screenshots/<target>/`), `kit shots --full`
the `shots-full` suite, and `--suite <name>` any other. A suite has `tags` (one Maestro run) or `stages`
(one run per tag set, in order). Stages exist because Maestro's own `executionOrder` breaks under tag
filters: a flow that wipes app state belongs in a last stage of its own. Flows get `PLATFORM=ios|android`
plus the suite's `env`.

`shots.suites` lists the suites `kit shots <target>` runs when neither `--suite` nor `--full` is given, for
screenshots that need a second fixture or another set of flows. They run in order on one build (the app is
built for the first suite only), and the run stops at the first that fails. Have each extend `shots` so its
PNGs land in the same raw dir, where `kit shots export` reads them. `--fixture` and `--no-fixture` apply to
one suite, so they need `--suite` here. `--out` sends every suite's PNGs to the one dir. `--json` prints `{ target, ok, suites: [...] }`.

```ts
maestro: { dir: 'maestro', suites: { 'shots-shelf': { extends: 'shots', tags: ['shelf'], fixture: 'full-shelf' } } },
shots: { suites: ['shots', 'shots-shelf'] },
```

`--suite a,b` runs those suites in order, the same way. A suite may name its own `device` (an AVD or
simulator, booted when it is not running) and, on Android, a `posture`: kit runs `adb emu fold` or
`adb emu unfold` on a foldable emulator and waits for the display to change before installing, so one
foldable AVD takes both the unfolded shots and the outer screen ones. `orientation: 'landscape'` turns an emulator by its sensor (`adb emu rotate`) after that: an unfolded
foldable ignores Maestro's `setOrientation`. A physical device is left as it is,
with a warning. Give such suites a `screenshots` dir or shot names of their own, so their PNGs do not
replace the phone ones.

```ts
maestro: {
  suites: {
    'shots-fold': { extends: 'shots', tags: ['fold'], device: 'pixel_fold', posture: 'unfolded' },
    'shots-fold-outer': { extends: 'shots', device: 'pixel_fold', posture: 'folded', env: { PREFIX: 'outer-' } },
  },
},
```

**The run.** One device is resolved first (see [Devices](devices.md)), then everything lands on it: the debug
build and install (`--no-build` drives what is installed), the 9:41 status bar when the suite asks, the
fixture (`--fixture <name>`, `--no-fixture`), then each stage. A failing stage stops the run and exits 1. The status bar stays pinned afterwards
(`kit device statusbar <target> --clear`).
Screenshots are the flows' `takeScreenshot` PNGs: a shot replaces the file of the same name and leaves the
rest. Maestro's logs stay under `<maestro.dir>/output/<target>-<suite>/`. Maestro drives simulators and
Android devices, not physical iPhones.

**Fixtures.** `<fixtures.dir>/<name>/` holds the files listed in `fixtures.files`; `ios` and `android`
are destination dirs inside the simulator's data container and the app's data dir. Loading stops the
app, replaces each destination (a stale file is never left over), and removes the `clear` dirs. `prepare`
runs on a staged copy first, with `KIT_FIXTURE`, `KIT_FIXTURE_DIR`, `KIT_PLATFORM` and `KIT_ROOT` set: the
place to rebase dates so an old capture reads as current. Android goes through `run-as`, so the installed
build must be debuggable (`kit app install android` installs one); a rooted adb is the fallback for load. `kit fixture dump` captures the same
files back, checkpoints SQLite WALs, and replaces the whole fixture dir only when the capture succeeded: files not listed in `fixtures.files`
do not survive a dump.

`kit lint` also runs `maestro check-syntax` over the flows, and `kit doctor` checks the Maestro version
against `maestro.version` and that Java 17+ is there. `kit add maestro` writes a starter flows directory.

## Recording the screen

`kit qa <platform> --record <dir>` records the screen at native size while each stage runs, one file per
stage: `<dir>/<suite>.<ext>`, then `<suite>-2.<ext>`, … (the same numbering as `--junit`). The Android
emulator writes MP4 (H.264) on current emulators and WebM (VP9) on older ones, which refuse `.mp4`: kit asks
for `<suite>.mp4` and falls back to `<suite>.webm`, so the stage's `recording` is the path actually written.
It asks for 60 fps at 25 Mbit/s, at most 180 s per recording; emulator 37.3 wrote about 20 Mbit/s at native
size. An iOS or iPad simulator writes H.264 `.mov`. The recording is stopped whether the flows pass or fail, so a failed run keeps its video; `--json` lists each file as the
stage's `recording`. A repo that wants one video per flow defines one suite per flow and runs them with
`--suite a,b`, which shares one build. `kit shots` has no `--record`.

Maestro's own recording is 100 kbit/s, and `adb shell screenrecord` falls back to 720x1280 on many devices,
so kit uses the emulator console (`adb emu screenrecord`) and `xcrun simctl io recordVideo`. That limits it
to an emulator or simulator: a physical Android device is refused. The Android emulator records the display
upright, so an app rotated by `orientation` is sideways in the file. The emulator caps one recording at
180 s (`--time-limit` defaults to and maxes at 180): a longer stage is cut short, kit warns naming the stage,
and its `--json` stage has `recordingTruncated: true`. Split a long suite into shorter ones. The file for a
stage is deleted before an Android recording starts, and a failed run keeps its video.

App Store previews need fixed sizes and Google Play takes a YouTube link, so converting (for example with
ffmpeg) is the repo's step. Also the repo's: start and stop marks inside a flow, tap injection, device
preferences, rotation, frame-time repair and editing.

A repo command that starts and stops a recording itself uses the helper:

```ts
import { recordingExt, startScreenRecording } from '@jordond/kit'

const rec = await startScreenRecording(
  ctx,
  'android',
  'emulator-5554',
  `rec/intro.${recordingExt('android')}`,
)
// … drive the app …
await rec.stop() // `rec.cancel()` on the way out of a failure
```

`stop()` waits until the file is above 0 bytes and the same size on two polls 500 ms apart (30 s limit).
When `ffprobe` is on PATH it must also read the file, which is a stronger check; without it the wait is
only size-stable and does not show the video decodes, so verify a recording before publishing it.
`--verbose` says which check was used. `startScreenRecording` creates the file's parent dir.
kit also ends a recording left running if it is interrupted.

## Maestro in CI

`.github/workflows/mobile-qa.yml` is a reusable workflow that runs `kit qa`: an iOS simulator on a macOS
runner and an Android emulator on a Linux runner with KVM, one job each (an Android emulator cannot run on
an arm64 macOS runner). Pin it by SHA like `mobile-distribute.yml`:

```yaml
on:
  pull_request:
jobs:
  qa:
    uses: jordond/kit/.github/workflows/mobile-qa.yml@<sha> # vX.Y.Z
    with:
      platform: both # ios | android | both
      suite: '' # a maestro.suites entry; empty = qa
      android-api: '36'
      # API 37 images need these; same as devices.android.emulatorArgs in kit.config.ts
      # emulator-args: -feature -HardwareDecoder
```

| Input                              | Default                         | Meaning                                                                                                                                                      |
| ---------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `platform`                         | `both`                          | `ios`, `android` or `both`                                                                                                                                   |
| `suite`                            | empty                           | `kit qa --suite`; empty runs the `qa` suite                                                                                                                  |
| `android-api`                      | `36`                            | API level of the Google Play system image the emulator uses                                                                                                  |
| `ios-device`                       | empty                           | Simulator name to boot first. Empty skips the explicit boot, so `kit qa ios` uses `maestro.devices.ios`, else the newest, largest iPhone                     |
| `emulator-args`                    | empty                           | Extra emulator arguments (`KIT_EMULATOR_ARGS`), after `devices.android.emulatorArgs`                                                                         |
| `device-timeout-ms`                | `600000`                        | How long kit waits for a device to boot (`KIT_DEVICE_TIMEOUT_MS`)                                                                                            |
| `maestro-version`                  | empty                           | Empty reads `maestro.version` from the config                                                                                                                |
| `bun-version`, `java-version`      | `1.3.14`, `21`                  | Tool versions; Java serves Gradle and Maestro (17 or newer)                                                                                                  |
| `ios-runner`, `android-runner`     | `macos-latest`, `ubuntu-latest` | Runner labels                                                                                                                                                |
| `artifact-name`, `timeout-minutes` | `qa`, `60`                      | Artifact prefix, job timeout. Artifacts are `<prefix>-<suite>-<platform>` (`qa-qa-ios`, `qa-nightly-android`), so calls with different suites do not collide |

Each job installs the repo's dependencies and Java and Gradle, installs Maestro at the pinned version, then
runs `kit qa`, which boots the device when none is running. On Linux the workflow installs only the chosen
API's Google Play system image and kit creates the AVD on it (fixtures go through `run-as`, never `adb root`);
`maestro.devices.android` names an AVD instead. Both jobs upload the Maestro run directories (`maestro.output`,
default `<maestro.dir>/output`) and a JUnit report as an artifact, pass or fail; the Android artifact also holds
the emulator log, which is what explains a boot that hung. The repo needs a `maestro` block in `kit.config.ts` and an app kit can build; the workflow takes no secrets, so a
build that needs some is not covered yet. It has not been run on a hosted runner.

Turning the raw shots into store images: [Store screenshots](shots.md).
