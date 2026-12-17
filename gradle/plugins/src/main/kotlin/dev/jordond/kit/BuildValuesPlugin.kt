package dev.jordond.kit

import com.android.build.api.variant.ApplicationVariant
import dev.jordond.kit.buildvalues.ANDROID
import dev.jordond.kit.buildvalues.BuildValuesManifest
import dev.jordond.kit.buildvalues.COMMON
import dev.jordond.kit.buildvalues.IOS
import dev.jordond.kit.buildvalues.SKIP_ENV
import dev.jordond.kit.buildvalues.buildValueProblems
import dev.jordond.kit.buildvalues.dotenvFile
import dev.jordond.kit.buildvalues.findManifest
import dev.jordond.kit.buildvalues.isArchive
import dev.jordond.kit.buildvalues.objectName
import dev.jordond.kit.buildvalues.parseDotenv
import dev.jordond.kit.buildvalues.parseManifest
import dev.jordond.kit.buildvalues.writeObject
import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.Project
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.provider.MapProperty
import org.gradle.api.provider.Property
import org.gradle.api.provider.Provider
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.TaskAction
import org.gradle.work.DisableCachingByDefault
import org.jetbrains.kotlin.gradle.dsl.KotlinProjectExtension

/**
 * `release.buildValues` inside the build (toolchain/build-values/src/BuildValues.kt has the shared part).
 * Without kit's manifest nothing is registered. With it:
 * - a KMP module generates `BuildValues` (commonMain), `AndroidBuildValues` (androidMain) and
 *   `IosBuildValues` (iosMain), each only when it has values;
 * - the Android app's release packaging and an Xcode archive fail on a missing or invalid value.
 *
 * The manifest is a configuration input (it decides which tasks exist). Values are execution-time
 * inputs, so changing one reuses the configuration cache and regenerates the file.
 */
internal class BuildValuesSupport private constructor(
    private val project: Project,
    private val text: String,
    private val manifest: BuildValuesManifest,
    private val values: Map<String, Provider<String>>,
) {
    fun generate() {
        val sourceSets = (project.extensions.getByName("kotlin") as KotlinProjectExtension).sourceSets
        mapOf(COMMON to "commonMain", ANDROID to "androidMain", IOS to "iosMain")
            .filterKeys { scope -> manifest.values.any { it.scope == scope } }
            .forEach { (scope, sourceSet) ->
                val task =
                    project.tasks.register("kitGenerate${objectName(scope)}", KitGenerateBuildValuesTask::class.java) {
                        description = "Generates ${objectName(scope)} from release.buildValues."
                        wire(this)
                        this.scope.set(scope)
                        archive.set(
                            if (scope == ANDROID) {
                                project.providers.provider { false }
                            } else {
                                project.providers.environmentVariable("ACTION").map { isArchive(it) }.orElse(false)
                            },
                        )
                        outputDir.set(project.layout.buildDirectory.dir("generated/kit/buildvalues/$sourceSet/kotlin"))
                    }
                // iosMain and androidMain appear when the module declares the targets, maybe after this.
                sourceSets.named { it == sourceSet }.configureEach {
                    kotlin.srcDir(task.flatMap(KitGenerateBuildValuesTask::outputDir))
                }
            }
    }

    private val check by lazy {
        project.tasks.register("kitCheckBuildValues", KitCheckBuildValuesTask::class.java) {
            description = "Fails when a build value an Android release needs is missing or invalid."
            wire(this)
        }
    }

    /** Only what makes a release app: lint and tests of the release variant need no values. */
    fun gate(variant: ApplicationVariant) {
        val v = variant.name.replaceFirstChar { it.uppercase() }
        val gated = setOf("package$v", "package${v}Bundle")
        val check = check // registered now: a task cannot be registered while another is configured
        project.tasks.named { it in gated }.configureEach { dependsOn(check) }
    }

    private fun wire(task: KitBuildValuesTask) {
        task.group = "kit"
        task.manifest.set(text)
        values.forEach { (key, value) -> task.values.put(key, value) }
        task.skip.set(
            project.providers
                .environmentVariable(SKIP_ENV)
                .map { it.isNotEmpty() }
                .orElse(false),
        )
    }

    companion object {
        fun of(project: Project): BuildValuesSupport? {
            val file = findManifest(project.rootDir) ?: return null
            val providers = project.providers
            val text = providers.fileContents(project.layout.projectDirectory.file(file.path)).asText.get()
            val manifest = parseManifest(text)
            val dotenv =
                providers
                    .fileContents(project.layout.projectDirectory.file(dotenvFile(file).path))
                    .asText
                    .map { parseDotenv(it) }
            val values =
                manifest.values.associate { value ->
                    val key = value.key
                    val fromFile = dotenv.map { it[key].orEmpty() }
                    key to providers.environmentVariable(key).orElse(fromFile).orElse("").map { it.trim() }
                }
            return BuildValuesSupport(project, text, manifest, values)
        }
    }
}

@DisableCachingByDefault(because = "Nothing worth caching")
abstract class KitBuildValuesTask : DefaultTask() {
    /** The text of kit's manifest: names and rules, no values. */
    @get:Input
    abstract val manifest: Property<String>

    @get:Input
    abstract val values: MapProperty<String, String>

    /** `kit release --skip build-values`. */
    @get:Input
    abstract val skip: Property<Boolean>

    protected fun require(platform: String) {
        if (skip.get()) return
        buildValueProblems(parseManifest(manifest.get()), platform, values.get())?.let { throw GradleException(it) }
    }
}

@DisableCachingByDefault(because = "Writes one small file")
abstract class KitGenerateBuildValuesTask : KitBuildValuesTask() {
    @get:Input
    abstract val scope: Property<String>

    /** Xcode is archiving: what it builds ships, so the iOS values have to be right. */
    @get:Input
    abstract val archive: Property<Boolean>

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @TaskAction
    fun generate() {
        if (archive.get()) require(IOS)
        writeObject(parseManifest(manifest.get()), scope.get(), values.get(), outputDir.get().asFile)
    }
}

@DisableCachingByDefault(because = "Only checks")
abstract class KitCheckBuildValuesTask : KitBuildValuesTask() {
    @TaskAction
    fun check() = require(ANDROID)
}
