plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// 版本号只认仓库根目录的 package.json(不另维护一份);versionCode = major*10000 + minor*100 + patch,保证升级递增
val appVersion: String = Regex("\"version\"\\s*:\\s*\"(\\d+\\.\\d+\\.\\d+)\"")
    .find(rootDir.resolve("../../package.json").readText())!!.groupValues[1]
val appVersionCode: Int = appVersion.split(".").map(String::toInt).let { (major, minor, patch) -> major * 10000 + minor * 100 + patch }

// 正式签名:CI 有签名 Secrets 时经环境变量传入;没有时只编 debug 包(见 .github/workflows/android.yml)
val keystorePath: String? = System.getenv("RALLYVOX_KEYSTORE")

android {
    namespace = "app.rallyvox.mobile"
    compileSdk = 35

    defaultConfig {
        applicationId = "app.rallyvox.mobile"
        minSdk = 26
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersion
    }

    signingConfigs {
        if (keystorePath != null) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = System.getenv("RALLYVOX_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("RALLYVOX_KEY_ALIAS")
                keyPassword = System.getenv("RALLYVOX_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            // 默认规则已保留 @JavascriptInterface 方法
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            if (keystorePath != null) signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
}
