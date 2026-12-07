package dev.jordond.kit

import com.android.build.api.dsl.CompileSdkSpec

/**
 * Sets compileSdk from catalog `app-android-sdk-compile`, plus the minor API level from the optional
 * `app-android-sdk-compileMinor`. Without the minor this is the plain integer, as before.
 */
internal fun kitCompileSdk(
    catalog: KitCatalog,
    setInt: (Int) -> Unit,
    setSpec: (CompileSdkSpec.() -> Unit) -> Unit,
) {
    val api = catalog.requireInt(KitCatalog.SDK_COMPILE, "Android compileSdk")
    val minor = catalog.optionalInt(KitCatalog.SDK_COMPILE_MINOR)
    if (minor == null) {
        setInt(api)
    } else {
        setSpec { version = release(api) { minorApiLevel = minor } }
    }
}
