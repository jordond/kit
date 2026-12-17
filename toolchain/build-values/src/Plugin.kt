package dev.jordond.kit.buildvalues

import org.jetbrains.amper.plugins.ExecutionAvoidance
import org.jetbrains.amper.plugins.Input
import org.jetbrains.amper.plugins.Output
import org.jetbrains.amper.plugins.TaskAction
import java.nio.file.Path

/**
 * Runs on every build: the toolchain does not track the environment, so a changed value would
 * otherwise be served from a stale output. The toolchain does not say whether a build is a release,
 * so only an Xcode archive is refused over a bad value.
 */
@TaskAction(executionAvoidance = ExecutionAvoidance.Disabled)
fun generate(
    @Output output: Path,
    @Input(inferTaskDependency = false) projectRoot: Path,
    scope: String,
) {
    val file =
        findManifest(projectRoot.toFile())
            ?: error("No $MANIFEST: set release.buildConstants in kit.config.ts and run `kit release build-values`")
    val manifest = parseManifest(file.readText())
    val dotenv = dotenvFile(file).takeIf { it.isFile }?.let { parseDotenv(it.readText()) }.orEmpty()
    val values = manifest.values.associate { it.key to (System.getenv(it.key) ?: dotenv[it.key]).orEmpty().trim() }
    if (scope != ANDROID && isArchive(System.getenv("ACTION")) && System.getenv(SKIP_ENV).isNullOrEmpty()) {
        buildValueProblems(manifest, IOS, values)?.let { error(it) }
    }
    writeObject(manifest, scope, values, output.toFile())
}
