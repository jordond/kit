package dev.jordond.kit

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import java.io.File

/** `release.buildValues` as constants, from kit's manifest and `.env` (BuildValuesPlugin.kt). */
internal object BuildValuesScenarios {
    private const val COMPILE = ":shared:compileAndroidMain"

    fun generated(fixture: Fixture) {
        setUp(fixture)
        fixture.build(COMPILE)
        val common = constants(fixture, "commonMain", "BuildValues")
        assertEquals("https://a.example/\\$1?q=\\\"x\\\"", common["API_URL"])
        assertEquals("", common["UNSET"])
        assertEquals("goog_one", constants(fixture, "androidMain", "AndroidBuildValues")["STORE_KEY"])
        assertFalse(file(fixture, "iosMain", "IosBuildValues").exists(), "an Android build generated the iOS object")

        // .env, then the environment: each regenerates without reconfiguring.
        env(fixture, "goog_two")
        val changed = fixture.build(COMPILE)
        assertTrue(changed.output.contains("Configuration cache entry reused"), changed.output.takeLast(3000))
        assertEquals("goog_two", constants(fixture, "androidMain", "AndroidBuildValues")["STORE_KEY"])
        val fromEnv = fixture.build(COMPILE, env = mapOf("ANDROID_STORE_KEY" to " goog_three "))
        assertTrue(fromEnv.output.contains("Configuration cache entry reused"), fromEnv.output.takeLast(3000))
        assertEquals("goog_three", constants(fixture, "androidMain", "AndroidBuildValues")["STORE_KEY"])
        assertTrue(fixture.build(COMPILE, env = mapOf("ANDROID_STORE_KEY" to "goog_three")).output.contains(":shared:kitGenerateAndroidBuildValues UP-TO-DATE"))
    }

    fun refused(fixture: Fixture) {
        env(fixture, "test_canary")
        fixture.build(":android:assembleDebug")
        val bad = fixture.fail(":android:kitCheckBuildValues").output
        assertTrue(bad.contains("ANDROID_STORE_KEY does not match ^goog_.+ (docs/store-key.md)"), bad.takeLast(3000))
        assertFalse(bad.contains("IOS_STORE_KEY"), "an Android check asked for an iOS value")
        assertFalse(bad.contains("test_canary"), "a value was printed")
        listOf(":android:assembleRelease", ":android:bundleRelease").forEach {
            assertTrue(fixture.build(it, "--dry-run").output.contains(":android:kitCheckBuildValues SKIPPED"), "$it is not gated")
        }
        assertFalse(fixture.build(":android:assembleDebug", "--dry-run").output.contains("kitCheckBuildValues"), "debug is gated")
        fixture.build(":android:kitCheckBuildValues", env = mapOf("KIT_SKIP_BUILD_VALUES" to "1"))
    }

    fun archive(fixture: Fixture) {
        val generate = ":shared:kitGenerateIosBuildValues"
        fixture.build(generate)
        assertEquals("", constants(fixture, "iosMain", "IosBuildValues")["STORE_KEY"])
        val refused = fixture.fail(generate, env = mapOf("ACTION" to "install")).output
        assertTrue(refused.contains("IOS_STORE_KEY is missing"), refused.takeLast(3000))
        fixture.build(generate, env = mapOf("ACTION" to "install", "IOS_STORE_KEY" to "appl_one"))
        assertEquals("appl_one", constants(fixture, "iosMain", "IosBuildValues")["STORE_KEY"])
    }

    private fun setUp(fixture: Fixture) {
        fixture.create()
        fixture.write(
            ".kit/build-values.properties",
            """
            package=dev.kit.fixture.values
            public=false
            values=API_URL,UNSET,ANDROID_STORE_KEY,IOS_STORE_KEY
            UNSET.optional=true
            ANDROID_STORE_KEY.constant=STORE_KEY
            ANDROID_STORE_KEY.platforms=android
            ANDROID_STORE_KEY.match=^goog_.+
            ANDROID_STORE_KEY.hint=docs/store-key.md
            IOS_STORE_KEY.constant=STORE_KEY
            IOS_STORE_KEY.platforms=ios
            """,
        )
        env(fixture, "goog_one")
        val probe = { set: String, name: String, body: String ->
            fixture.write("shared/src/$set/kotlin/dev/kit/fixture/values/$name.kt", "package dev.kit.fixture.values\n\n$body")
        }
        probe("commonMain", "Common", "internal val api: String = BuildValues.API_URL")
        probe("androidMain", "Android", "internal val key: String = AndroidBuildValues.STORE_KEY + BuildValues.API_URL")
        probe("iosMain", "Ios", "internal val key: String = IosBuildValues.STORE_KEY + BuildValues.API_URL")
    }

    private fun env(
        fixture: Fixture,
        storeKey: String,
    ) = fixture.file(".env").writeText(
        "export API_URL='https://a.example/\\$1?q=\"x\"' # note\nANDROID_STORE_KEY=$storeKey # note\nANDROID_STORE_KEY=second\n",
    )

    private fun file(
        fixture: Fixture,
        sourceSet: String,
        name: String,
    ): File = fixture.file("shared/build/generated/kit/buildvalues/$sourceSet/kotlin/dev/kit/fixture/values/$name.kt")

    private fun constants(
        fixture: Fixture,
        sourceSet: String,
        name: String,
    ): Map<String, String> =
        Regex("""const val (\w+): String = "(.*)"""")
            .findAll(file(fixture, sourceSet, name).readText())
            .associate { it.groupValues[1] to it.groupValues[2] }
}
