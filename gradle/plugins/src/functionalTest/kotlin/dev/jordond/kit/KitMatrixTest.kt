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
                    dynamicTest("a missing catalog key fails naming it") { missingCatalogKey(fixture) },
                    dynamicTest("nested modules get path namespaces; duplicates fail") {
                        SigningScenarios.nestedNamespaces(Fixture(File(tmp, "${cell.name}-nested"), cell))
                    },
                )
            val b3 =
                if (cell == KitMatrixCell.MAX) {
                    listOf(dynamicTest("android.baseline + jvm.app configure") { b3(Fixture(File(tmp, "b3"), cell)) })
                } else {
                    emptyList()
                }
            dynamicContainer(cell.toString(), nodes + b3) as DynamicContainer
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
            assertTrue(out.contains("kit-compileSdkMinor=1"), "$it compileSdk minor: ${out.takeLast(2000)}")
        }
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
