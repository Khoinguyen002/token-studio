plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// FCM is only wired when the (git-ignored) Firebase config is present.
val hasFirebase = file("google-services.json").exists()
if (hasFirebase) apply(plugin = "com.google.gms.google-services")

val studioUrl: String = (findProperty("studioUrl") as String?) ?: "https://agent.dounus.id.vn"

android {
    namespace = "vn.id.dounus.kstudio"
    compileSdk = 35

    defaultConfig {
        applicationId = "vn.id.dounus.kstudio"
        minSdk = 24
        targetSdk = 35
        versionCode = System.getenv("GITHUB_RUN_NUMBER")?.toIntOrNull() ?: 1
        versionName = "1.0.0"
        buildConfigField("String", "STUDIO_URL", "\"$studioUrl\"")
        buildConfigField("boolean", "HAS_FIREBASE", hasFirebase.toString())
    }

    buildFeatures { buildConfig = true }

    signingConfigs {
        val ks = System.getenv("KSTUDIO_KEYSTORE")
        if (ks != null) {
            create("release") {
                storeFile = file(ks)
                storePassword = System.getenv("KSTUDIO_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("KSTUDIO_KEY_ALIAS")
                keyPassword = System.getenv("KSTUDIO_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfigs.findByName("release")?.let { signingConfig = it }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation(platform("com.google.firebase:firebase-bom:33.1.2"))
    implementation("com.google.firebase:firebase-messaging")
}
