# kit setup action

Composite action for repos that use kit. Sets up Bun, installs dependencies, and optionally Java + Gradle, Ruby with kit's fastlane bundle, mise, KVM, the Kotlin toolchain cache, and an Xcode version.

```yaml
- uses: actions/checkout@v7
- uses: jordond/kit/.github/actions/setup@v0.1.0 # match the @jordond/kit version in bun.lock
  with:
    java: true # Temurin 21 + gradle/actions/setup-gradle
    ruby: true # Ruby 3.4 + kit's fastlane bundle
- run: kit check
```

Dependencies install from the root `package.json`, and from `.kit/package.json` when the repo keeps kit there
(Kotlin toolchain apps). Either way `kit` is on `PATH` for later steps.

| Input          | Default | Effect                                                                                                                                                                   |
| -------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bun-version`  | `''`    | Empty: see [Bun version](#bun-version).                                                                                                                                  |
| `java`         | `false` | `true` = Temurin 21, or a version (`'17'`). Also runs `gradle/actions/setup-gradle`.                                                                                     |
| `ruby`         | `false` | `true` = Ruby 3.4, or a version. Needs `install: true`.                                                                                                                  |
| `mise`         | `false` | `true` runs `jdx/mise-action` (tools from `mise.toml`), which also installs bun when `mise.toml` pins it.                                                                |
| `install`      | `true`  | `bun install --frozen-lockfile`.                                                                                                                                         |
| `kvm`          | `false` | `true` makes `/dev/kvm` usable by the runner user (Linux, for the Android emulator). No-op elsewhere.                                                                    |
| `kotlin-cache` | `false` | `true` redirects the Kotlin toolchain's cache dirs into `RUNNER_TEMP` and caches them. Remove a hand-written `~/.cache/JetBrains/Kotlin` cache step when you turn it on. |
| `xcode`        | `''`    | An Xcode version (`'26'`, `'26.2'`) selected with `xcode-select` on macOS; fails listing the installed ones.                                                             |

apt packages and Playwright browsers stay workflow steps: which ones, and what keys their cache, are the repo's.

## Bun version

The first of these that names a version decides which bun runs:

1. The `bun-version` input.
2. With `mise: true`, the `bun` pin under `[tools]` in `mise.toml` (or `.mise.toml`). mise installs it and
   `oven-sh/setup-bun` is skipped, so CI runs the bun that `mise install` gives a developer. A second bun
   from setup-bun would go first on `PATH` and win.
3. `packageManager` (`bun@x`) or `devEngines.packageManager` in the root package.json, else in
   `.kit/package.json`.
4. `1.3.14`, with a warning in the run's annotations: the repo pins no bun, so nothing keeps CI and local
   runs on the same one. The default is the bun kit's own CI runs.

The action prints the bun it ended up with and where the version came from. `kit doctor` warns when the
pins in 2 and 3 disagree with each other or with the bun on `PATH`.

With `ruby`, the action exports `BUNDLE_GEMFILE=node_modules/@jordond/kit/fastlane/Gemfile`, `BUNDLE_PATH=$RUNNER_TEMP/kit-bundle` and `BUNDLE_FROZEN=true`, restores the bundle from a cache keyed on kit's `Gemfile.lock`, and runs `bundle install`. Gems never land in `node_modules`; a kit bump that changes the lockfile gets a fresh cache.

Pin the action to the same tag as the kit version the repo installs, so the action and the package agree.
