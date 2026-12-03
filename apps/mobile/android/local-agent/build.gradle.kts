import java.nio.file.Files
import java.nio.file.StandardCopyOption
import javax.inject.Inject
import org.gradle.process.ExecOperations

plugins {
    id("com.android.library")
}

abstract class BuildShareGateway @Inject constructor(private val executor: ExecOperations) :
    DefaultTask() {
    @get:Internal abstract val repository: DirectoryProperty
    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val serviceSources: DirectoryProperty
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val buildInputs: ConfigurableFileCollection
    @get:Internal abstract val sdk: DirectoryProperty
    @get:OutputDirectory abstract val libraries: DirectoryProperty

    @TaskAction
    fun build() {
        val root = repository.get().asFile
        val windows = System.getProperty("os.name").startsWith("Windows", ignoreCase = true)
        val host =
            when {
                windows -> "windows-x86_64"
                System.getProperty("os.name").startsWith("Mac") -> "darwin-x86_64"
                else -> "linux-x86_64"
            }
        val suffix = if (windows) ".cmd" else ""
        val linker =
            sdk.get()
                .file(
                    "ndk/27.1.12297006/toolchains/llvm/prebuilt/$host/bin/aarch64-linux-android26-clang$suffix",
                )
                .asFile
        check(linker.isFile) {
            "Install Android NDK 27.1.12297006 to build the local share gateway"
        }
        executor.exec {
            workingDir(root)
            environment("CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER", linker.absolutePath)
            commandLine(
                "cargo",
                "rustc",
                "--locked",
                "--release",
                "-p",
                "wingmate-service",
                "--lib",
                "--target",
                "aarch64-linux-android",
                "--crate-type",
                "cdylib",
                "--",
                "-C",
                "link-arg=-Wl,-z,max-page-size=16384,-z,common-page-size=16384",
            )
        }
        val library = "libwingmate_service.so"
        val destination = libraries.get().file("arm64-v8a/$library").asFile
        destination.parentFile.mkdirs()
        Files.copy(
            root.resolve("target/aarch64-linux-android/release/$library").toPath(),
            destination.toPath(),
            StandardCopyOption.REPLACE_EXISTING,
        )
    }
}

val buildShareGateway =
    tasks.register<BuildShareGateway>("buildShareGateway") {
        val root = rootProject.layout.projectDirectory.dir("../../..")
        repository.set(root)
        serviceSources.set(root.dir("crates/wingmate-service"))
        buildInputs.from(
            root.file("Cargo.toml"),
            root.file("Cargo.lock"),
            root.dir("apps/launcher"),
            root.file("src-tauri/icons/logo.svg"),
            root.file("runtime/control.mjs"),
        )
        sdk.set(androidComponents.sdkComponents.sdkDirectory)
        libraries.set(layout.buildDirectory.dir("generated/shareGateway/jniLibs"))
    }

androidComponents.onVariants { variant ->
    variant.sources.jniLibs?.addGeneratedSourceDirectory(
        buildShareGateway,
        BuildShareGateway::libraries,
    )
}

android {
    namespace = "dev.wingmate.mobile.runtime"
    compileSdk = 36

    defaultConfig {
        minSdk = 26
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    api("androidx.lifecycle:lifecycle-livedata-core:2.10.0")
    implementation(project(":phone-control"))
    implementation(project(":network"))
    implementation("org.tukaani:xz:1.10")
    testImplementation("junit:junit:4.13.2")
}
