package dev.jordond.kit

import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.DynamicContainer
import org.junit.jupiter.api.DynamicContainer.dynamicContainer
import org.junit.jupiter.api.DynamicNode
import org.junit.jupiter.api.DynamicTest.dynamicTest
import org.junit.jupiter.api.TestFactory
import java.io.File

/**
 * The TestKit matrix (PLAN §14). Each cell builds one fixture and runs these in order; the full set
 * runs at both min and max. B3 (android.baseline, jvm.app) is a configuration-level check at max.
 */
class KitMatrixTest {
    /** Fixtures live in build/kit-fixtures/<cell> so a failed run can be inspected. */
    private val tmp = File(System.getProperty("kit.fixturesDir") ?: error("kit.fixturesDir not set")).apply { deleteRecursively() }

    @TestFactory
    fun matrix(): List<DynamicNode> =
        KitMatrixCell.selected().map { cell ->
            val fixture by lazy { Fixture(File(tmp, cell.name), cell).also { it.create() } }
            val nodes =
                listOf(
                    dynamicTest("-Pkit.versionCode lands in the APK and BuildInfo") { versionsLand(fixture) },
                    dynamicTest("a changed -Pkit.versionCode reuses the configuration cache") { ccReused(fixture) },
                    dynamicTest("lint registers spotlessCheck") { lint(fixture) },
                    dynamicTest("an unsigned release build fails") { unsignedFails(fixture) },
                    dynamicTest("alias or password missing fails naming them") { SigningScenarios.partialEnv(fixture) },
                    dynamicTest("a release build signs from ANDROID_KEYSTORE_*, deletes the keystore, leaks nothing") {
                        SigningScenarios.fromEnv(fixture)
                    },
                    dynamicTest("a release build signs from -Pkit.keystoreFile, leaks nothing") { SigningScenarios.fromKeystoreFile(fixture) },
                    dynamicTest("allowDebugFallback signs with AGP's debug key (empty ANDROID_USER_HOME)") {
                        SigningScenarios.debugFallback(fixture)
                    },
                    dynamicTest("without compileMinor, compileSdk is the plain integer") { absentMinor(fixture) },
                    dynamicTest("a missing catalog key fails naming it") { missingCatalogKey(fixture) },
                    dynamicTest("nested modules get path namespaces; duplicates fail") {
                        SigningScenarios.nestedNamespaces(Fixture(File(tmp, "${cell.name}-nested"), cell))
                    },
                )
            val b3 =
                listOf(
                    dynamicTest("android.baseline + jvm.app + js + compileMinor + versionKey") {
                        b3(Fixture(File(tmp, "b3-${cell.name}"), cell))
                    },
                    dynamicTest("versionName on the task wins; no app-android-version still configures") {
                        versionNameWiring(Fixture(File(tmp, "versionname-${cell.name}"), cell))
                    },
                )
            val values by lazy { Fixture(File(tmp, "${cell.name}-values"), cell) }
            val buildValues =
                listOf(
                    dynamicTest("build values become constants and regenerate on a configuration cache hit") {
                        BuildValuesScenarios.generated(values)
                    },
                    dynamicTest("an Android release refuses a bad build value") { BuildValuesScenarios.refused(values) },
                    dynamicTest("an Xcode archive refuses a bad build value") { BuildValuesScenarios.archive(values) },
                )
            dynamicContainer(cell.toString(), nodes + b3 + buildValues) as DynamicContainer
        }

    private fun versionsLand(fixture: Fixture) {
        fixture.build(":android:assembleDebug", "-Pkit.versionCode=42", "-Pkit.versionName=9.9.9")
        val metadata = fixture.file("android/build/outputs/apk/debug/output-metadata.json").readText()
        assertTrue(metadata.contains("\"versionCode\": 42"), metadata)
        assertTrue(metadata.contains("\"versionName\": \"9.9.9\""), metadata)

        val buildInfo = buildInfo(fixture).readText()
        assertTrue(buildInfo.contains("package dev.kit.fixture.core.platform"), buildInfo)
        assertTrue(buildInfo.contains("internal object BuildConstants"), buildInfo)
        assertTrue(buildInfo.contains("VERSION_NAME: String = \"9.9.9\""), buildInfo)
        assertTrue(buildInfo.contains("VERSION_CODE: Int = 42"), buildInfo)
        assertTrue(buildInfo.contains("IS_INTERNAL: Boolean = false"), buildInfo)
        assertTrue(buildInfo.contains("GIT_SHA: String = \""), buildInfo)
    }

    private fun ccReused(fixture: Fixture) {
        val result = fixture.build(":android:assembleDebug", "-Pkit.versionCode=43", "-Pkit.versionName=9.9.9", "-Pkit.internal=true")
        assertTrue(result.output.contains("Configuration cache entry reused"), "expected a configuration cache hit")
        val metadata = fixture.file("android/build/outputs/apk/debug/output-metadata.json").readText()
        assertTrue(metadata.contains("\"versionCode\": 43"), metadata)
        val buildInfo = buildInfo(fixture).readText()
        assertTrue(buildInfo.contains("VERSION_CODE: Int = 43"), buildInfo)
        assertTrue(buildInfo.contains("IS_INTERNAL: Boolean = true"), buildInfo)
    }

    private fun lint(fixture: Fixture) {
        val result = fixture.build("spotlessCheck", "--dry-run")
        listOf(":spotlessCheck", ":shared:spotlessCheck", ":android:spotlessCheck", ":shared:spotlessKotlin").forEach {
            assertTrue(result.output.contains("$it SKIPPED"), "missing $it")
        }
    }

    private fun unsignedFails(fixture: Fixture) {
        val result = fixture.fail(":android:assembleRelease")
        assertTrue(result.output.contains(NO_SIGNING), result.output.takeLast(4000))
    }

    private fun missingCatalogKey(fixture: Fixture) {
        val catalog = fixture.file("gradle/libs.versions.toml")
        val original = catalog.readText()
        try {
            catalog.writeText(original.lines().filterNot { it.startsWith("app-android-sdk-min") }.joinToString("\n"))
            val result = fixture.fail("help")
            assertTrue(result.output.contains("has no version 'app-android-sdk-min'"), result.output.takeLast(4000))
        } finally {
            catalog.writeText(original)
        }
    }

    private fun absentMinor(fixture: Fixture) {
        val out = fixture.build(":android:printCompileSdk").output
        assertTrue(out.contains("kit-compileSdk=37 minor=null"), out.takeLast(2000))
        val kmp = fixture.build(":shared:printCompileSdk").output
        assertTrue(kmp.contains("kit-kmp compileSdk=37 minor=null"), kmp.takeLast(2000))
    }

    private fun versionNameWiring(fixture: Fixture) {
        fixture.create(withB3 = true)
        val server = fixture.file("server/build.gradle.kts")
        val original = server.readText()
        val override = "\ntasks.named<dev.jordond.kit.KitGenerateBuildInfoTask>(\"kitGenerateBuildInfo\") { versionName.set(\"from-task\") }\n"
        val generated = fixture.file("server/build/generated/kit/buildinfo/main/kotlin/dev/kit/fixture/server/Version.kt")
        // With versionKey.
        server.writeText(original + override)
        fixture.build(":server:kitGenerateBuildInfo")
        assertTrue(generated.readText().contains("VERSION_NAME: String = \"from-task\""), generated.readText())
        // Without versionKey.
        server.writeText(original.replace("versionKey = \"api-server-version\"", "") + override)
        fixture.build(":server:kitGenerateBuildInfo")
        assertTrue(generated.readText().contains("VERSION_NAME: String = \"from-task\""), generated.readText())
        // No app-android-version and no versionKey: configuring (help) still works, as before.
        server.writeText(original.replace("versionKey = \"api-server-version\"", ""))
        val catalog = fixture.file("gradle/libs.versions.toml")
        catalog.writeText(catalog.readText().lines().filterNot { it.startsWith("app-android-version") }.joinToString("\n"))
        val settings = fixture.file("settings.gradle.kts")
        settings.writeText(
            settings.readText().replace("include(\":shared\", \":android\")", "").replace("include(\":android:baseline\", \":server\", \":jslib\")", "include(\":server\")"),
        )
        fixture.build(":server:help")
        // ... and realising the task then fails naming the key.
        val result = fixture.fail(":server:kitGenerateBuildInfo")
        assertTrue(result.output.contains("has no version 'app-android-version'"), result.output.takeLast(3000))
    }

    private fun b3(fixture: Fixture) {
        fixture.create(withB3 = true)
        val result = fixture.fail(":android:verifyBaselineProfile")
        assertTrue(result.output.contains("Baseline profile missing or empty"), result.output.takeLast(4000))
        val tasks = fixture.build(":android:baseline:tasks", "--all").output
        assertTrue(tasks.contains("pixel6Api34"), "managed device not registered")
        val run = fixture.build(":server:run", "-Pkit.versionName=9.9.9").output
        assertTrue(run.contains("kit-server 21"), "jvm.app did not run on the catalog's JVM 21 toolchain")
        assertTrue(run.contains("7.8.9") && !run.contains("9.9.9"), "versionKey did not win over -Pkit.versionName: $run")
        val generated = "server/build/generated/kit/buildinfo/main/kotlin/dev/kit/fixture/server/Version.kt"
        assertTrue(fixture.file(generated).isFile, "missing $generated")
        listOf(":android", ":android:baseline").forEach {
            val out = fixture.build("$it:printCompileSdk").output
            assertTrue(out.contains("kit-compileSdk=37 minor=1"), "$it compileSdk minor: ${out.takeLast(2000)}")
        }
        val kmp = fixture.build(":shared:printCompileSdk").output
        assertTrue(kmp.contains("kit-kmp compileSdk=37 minor=1"), kmp.takeLast(3000))
        val js = fixture.build(":jslib:tasks", "--all").output
        assertTrue(js.contains("jsNodeTest") && js.contains("jsBrowserTest"), "js(nodejs = true) did not add both: ${js.takeLast(2000)}")
        val server = fixture.file("server/build.gradle.kts")
        val original = server.readText()
        try {
            server.writeText(original.replace("api-server-version", "nope"))
            val missing = fixture.fail(":server:help")
            assertTrue(missing.output.contains("has no version 'nope'"), missing.output.takeLast(4000))
        } finally {
            server.writeText(original)
        }
    }

    private fun buildInfo(fixture: Fixture): File =
        fixture.file("shared/build/generated/kit/buildinfo/commonMain/kotlin/dev/kit/fixture/core/platform/BuildConstants.kt")

    private companion object {
        const val NO_SIGNING = "kit.release: no signing config; set ANDROID_KEYSTORE_* or pass -Pkit.keystoreFile"
    }
}
