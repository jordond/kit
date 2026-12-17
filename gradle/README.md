Plugin usage, catalog keys and `kit { }` options are in [docs/gradle.md](../docs/gradle.md). This file is for contributors.

# kit Gradle conventions

Two artifacts, published by `bun run build:gradle` (`./gradlew publishKit`) into `gradle/maven`, the
file Maven repo inside the npm package (PLAN §13.2):

- `dev.jordond.kit:kit-settings`: the settings plugin. It never references AGP, KGP or Compose types (spike S7).
- `dev.jordond.kit:kit-plugins`: every project plugin.

Both POMs carry no dependencies. AGP, KGP, Compose and spotless come from the app's root
`plugins { alias(...) apply false }`, so kit never forces an upgrade.

The build-values generator (`BuildValues.kt`) lives in `../toolchain/build-values/src`, because the Kotlin
toolchain plugin has to hold its own sources; `kitSharedSources` copies it into `kit-plugins`.

## Tests

```sh
cd gradle
./gradlew kitMatrix                     # min and max
./gradlew kitMatrix -Pkit.matrix=max    # one cell
```

`kitMatrix` publishes both artifacts to `build/kit-test-repo` and runs TestKit fixtures that resolve
kit the way apps do, with the configuration cache on. The fixtures are a KMP library and an Android app, plus a
baseline producer, a JVM app and a Node JS library at max. Cells: min = AGP 9.2.1, Kotlin 2.4.0, Compose 1.11.1, Gradle 9.6.1;
max = AGP 9.4.1, Kotlin 2.4.21, Compose 1.12.2, kit's Gradle. Fixtures stay in `plugins/build/kit-fixtures`.

## Dev loop

`KIT_GRADLE_DEV=~/dev/kit/gradle` makes an app's settings `includeBuild` this directory instead of the
published jars (§13.2 snippet).
