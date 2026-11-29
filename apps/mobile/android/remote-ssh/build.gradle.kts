plugins {
    id("com.android.library")
}

android {
    namespace = "dev.wingmate.mobile.ssh"
    compileSdk = 36

    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("com.github.mwiede:jsch:2.28.8")
    implementation("org.bouncycastle:bcprov-jdk18on:1.85.2")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
    testImplementation("org.apache.sshd:sshd-core:2.20.1")
    testImplementation("org.apache.sshd:sshd-sftp:2.20.1")
}
