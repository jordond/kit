package dev.jordond.kit.buildvalues

import java.io.File
import java.io.StringReader
import java.util.Properties
import java.util.regex.PatternSyntaxException

/*
 * Build values as Kotlin constants, shared by the Kotlin toolchain plugin beside this file and by the
 * Gradle plugin `dev.jordond.kit.release` (gradle/plugins/build.gradle.kts copies it in). JDK only.
 *
 * A build cannot evaluate kit.config.ts, so kit writes the names and rules of `release.buildValues` to
 * [MANIFEST]. The values are read here, while building, so a build started by Android Studio or Xcode
 * gets them too. Messages name keys and rules, never values.
 */

internal const val MANIFEST = ".kit/build-values.properties"

/** Set by `kit release --skip build-values`, so the build does not refuse what kit was told to allow. */
internal const val SKIP_ENV = "KIT_SKIP_BUILD_VALUES"

internal const val COMMON = "common"
internal const val ANDROID = "android"
internal const val IOS = "ios"

internal class BuildValue(
    val key: String,
    val constant: String,
    private val platforms: Set<String>,
    val optional: Boolean,
    val match: String?,
    val hint: String?,
) {
    /** The object the constant goes in: its platform's when it has only one, else the common one. */
    val scope: String get() = platforms.singleOrNull() ?: COMMON

    fun isFor(platform: String): Boolean = platforms.isEmpty() || platform in platforms
}

internal class BuildValuesManifest(
    val packageName: String,
    val publicApi: Boolean,
    val values: List<BuildValue>,
)

/** The manifest of the repo `from` is in; the directory above `.kit` is the repo root. */
internal fun findManifest(from: File): File? =
    generateSequence(from.absoluteFile) { it.parentFile }
        .map { it.resolve(MANIFEST) }
        .firstOrNull { it.isFile }

internal fun dotenvFile(manifest: File): File = manifest.parentFile.parentFile.resolve(".env")

internal fun parseManifest(text: String): BuildValuesManifest {
    val properties = Properties().apply { load(StringReader(text)) }

    fun list(name: String) = properties.getProperty(name).orEmpty().split(',').map { it.trim() }.filter { it.isNotEmpty() }
    return BuildValuesManifest(
        packageName = properties.getProperty("package") ?: error("$MANIFEST has no package; run `kit release build-values`"),
        publicApi = properties.getProperty("public").toBoolean(),
        values =
            list("values").map { key ->
                BuildValue(
                    key = key,
                    constant = properties.getProperty("$key.constant") ?: key,
                    platforms = list("$key.platforms").toSet(),
                    optional = properties.getProperty("$key.optional").toBoolean(),
                    match = properties.getProperty("$key.match"),
                    hint = properties.getProperty("$key.hint"),
                )
            },
    )
}

private val LINE = Regex("""^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$""")
private val QUOTED = Regex("""^(['"`])(.*?)\1\s*(?:#.*)?$""")

/** `.env` as kit reads it (src/lib/dotenv.ts): the first line of a key wins, nothing is expanded. */
internal fun parseDotenv(text: String): Map<String, String> {
    val out = LinkedHashMap<String, String>()
    for (line in text.split('\n')) {
        val (key, raw) = LINE.find(line)?.destructured ?: continue
        if (key !in out) out[key] = dotenvValue(raw)
    }
    return out
}

private fun dotenvValue(raw: String): String {
    if (raw.startsWith("#")) return ""
    val quoted = QUOTED.find(raw)
    var value = quoted?.groupValues?.get(2) ?: raw.replace(Regex("""\s+#.*$"""), "")
    if (quoted?.groupValues?.get(1) == "\"") {
        value = value.replace(Regex("""(?<!\\)\\n"""), "\n").replace(Regex("""(?<!\\)\\r"""), "\r")
    }
    return value.replace(Regex("""\\\$(?=[\s\S])""")) { "$" }
}

/**
 * The problems of `platform`'s values as one message, or null: the `missing` / `match` rules kit checks
 * before a release. `env.schema` rules are TypeScript, so only kit checks those.
 */
internal fun buildValueProblems(
    manifest: BuildValuesManifest,
    platform: String,
    values: Map<String, String>,
): String? {
    val problems =
        manifest.values.filter { it.isFor(platform) }.mapNotNull { value ->
            val text = values[value.key].orEmpty()
            val problem =
                when {
                    text.isEmpty() -> if (value.optional) null else "is missing"
                    value.match != null && !matches(value, text) -> "does not match ${value.match}"
                    else -> null
                }
            problem?.let { "    ${value.key} $it" + value.hint?.let { hint -> " ($hint)" }.orEmpty() }
        }
    if (problems.isEmpty()) return null
    return "Missing or invalid build values for $platform:\n${problems.joinToString("\n")}\n" +
        "  Set them in .env at the repo root, or in the environment of the build"
}

private fun matches(
    value: BuildValue,
    text: String,
): Boolean =
    try {
        Regex(value.match!!).containsMatchIn(text)
    } catch (_: PatternSyntaxException) {
        error("release.buildValues.${value.key}.match is not a regular expression Java can read: ${value.match}")
    }

/** `ACTION` is what Xcode exports to a build phase; `install` is an archive, which is what ships. */
internal fun isArchive(action: String?): Boolean = action == "install"

internal fun objectName(scope: String): String =
    when (scope) {
        ANDROID -> "AndroidBuildValues"
        IOS -> "IosBuildValues"
        else -> "BuildValues"
    }

/** Write the object of `scope` under `output`, replacing what was there; nothing when it has no values. */
internal fun writeObject(
    manifest: BuildValuesManifest,
    scope: String,
    values: Map<String, String>,
    output: File,
) {
    output.deleteRecursively()
    output.mkdirs()
    val mine = manifest.values.filter { it.scope == scope }
    if (mine.isEmpty()) return
    val visibility = if (manifest.publicApi) "public" else "internal"
    val name = objectName(scope)
    val file = output.resolve(manifest.packageName.replace('.', '/')).resolve("$name.kt")
    file.parentFile.mkdirs()
    file.writeText(
        buildString {
            appendLine("// Generated by kit from release.buildValues. Do not edit. A blank value is unset.")
            appendLine("package ${manifest.packageName}")
            appendLine()
            appendLine("$visibility object $name {")
            mine.forEach { appendLine("    $visibility const val ${it.constant}: String = \"${escape(values[it.key].orEmpty())}\"") }
            appendLine("}")
        },
    )
}

private fun escape(text: String): String =
    buildString {
        text.forEach { char ->
            when (char) {
                '\\' -> append("\\\\")
                '"' -> append("\\\"")
                '$' -> append("\\$")
                '\n' -> append("\\n")
                '\r' -> append("\\r")
                '\t' -> append("\\t")
                else -> append(char)
            }
        }
    }
