import java.io.File
import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

// FCM solo se activa cuando el equipo tiene el archivo de Firebase.
// Sin él la app compila y funciona; simplemente no recibe push con la app cerrada.
// Si lo usas, el JSON debe incluir los dos paquetes: el de producción y el .dev.
if (file("google-services.json").exists()) {
    apply(plugin = "com.google.gms.google-services")
}

// ---------------------------------------------------------------------------
// Versión
// Se lee de version.properties y se puede sobrescribir al compilar:
//   ./gradlew :app:assembleRelease -PversionCode=2 -PversionName=0.2.0
// ---------------------------------------------------------------------------
val versionProperties = Properties().apply {
    val file = rootProject.file("version.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}
val appVersionCode = providers.gradleProperty("versionCode").orNull?.toInt()
    ?: versionProperties.getProperty("VERSION_CODE", "1").toInt()
val appVersionName = providers.gradleProperty("versionName").orNull
    ?: versionProperties.getProperty("VERSION_NAME", "0.1.0")

// ---------------------------------------------------------------------------
// URLs por tipo de build
// debug  -> equipo local (emulador o IP de la máquina)
// release -> producción, siempre HTTPS
// Se pueden sobrescribir con -PsvaBaseUrl=... y -PsirpefBaseUrl=...
// ---------------------------------------------------------------------------
val debugSvaBaseUrl = "http://10.0.2.2:5005/"
val debugSirpefBaseUrl = "http://10.0.2.2:3101/api/"
val releaseSvaBaseUrl = "https://sva.mppef.gob.ve/"
val releaseSirpefBaseUrl = "https://sirpefoffice.mppef.gob.ve/api/"

val svaBaseUrlOverride = providers.gradleProperty("svaBaseUrl").orNull
val sirpefBaseUrlOverride = providers.gradleProperty("sirpefBaseUrl").orNull

val effectiveDebugSva = svaBaseUrlOverride ?: debugSvaBaseUrl
val effectiveDebugSirpef = sirpefBaseUrlOverride ?: debugSirpefBaseUrl
val effectiveReleaseSva = svaBaseUrlOverride ?: releaseSvaBaseUrl
val effectiveReleaseSirpef = sirpefBaseUrlOverride ?: releaseSirpefBaseUrl

// ---------------------------------------------------------------------------
// Firma de release
// El keystore y sus contraseñas viven fuera de git:
//   <repo>/keystore.properties  y  <repo>/keystore/sirpefoffice-release.jks
// Crea el keystore una sola vez con ./mobile/scripts/create-release-keystore.sh
// ---------------------------------------------------------------------------
val keystorePropertiesFile = rootProject.file("../keystore.properties")
val keystoreProperties = Properties().apply {
    if (keystorePropertiesFile.exists()) {
        keystorePropertiesFile.inputStream().use { load(it) }
    }
}
val keystoreReady = keystorePropertiesFile.exists()
if (keystoreReady) {
    val missing = listOf("storeFile", "storePassword", "keyAlias", "keyPassword")
        .filter { keystoreProperties.getProperty(it).isNullOrBlank() }
    if (missing.isNotEmpty()) {
        throw GradleException(
            "keystore.properties está incompleto: faltan ${missing.joinToString(", ")}",
        )
    }
}
fun releaseKeystoreFile(path: String): File =
    if (File(path).isAbsolute) File(path) else rootProject.file("../$path")

// Permite capturas en release solo cuando se compila a propósito para pruebas:
//   ./gradlew :app:assembleRelease -PallowScreenshots=true
// Sin la propiedad, release mantiene FLAG_SECURE. Debug siempre permite capturas.
val allowScreenshots = providers.gradleProperty("allowScreenshots")
    .orElse("false")
    .get()
    .toBoolean()

// Escape temporal para redes internas sin TLS. Por defecto release exige HTTPS.
val allowHttpRelease = providers.gradleProperty("allowHttpRelease")
    .orElse("false")
    .get()
    .toBoolean()

android {
    namespace = "ve.gob.mppef.sirpefoffice.firma"
    compileSdk = 35

    defaultConfig {
        applicationId = "ve.gob.mppef.sirpefoffice.firma"
        minSdk = 26
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersionName

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        vectorDrawables { useSupportLibrary = true }

        buildConfigField("boolean", "ALLOW_SCREENSHOTS", allowScreenshots.toString())
    }

    signingConfigs {
        if (keystoreReady) {
            create("release") {
                storeFile = releaseKeystoreFile(keystoreProperties.getProperty("storeFile"))
                storePassword = keystoreProperties.getProperty("storePassword")
                keyAlias = keystoreProperties.getProperty("keyAlias")
                keyPassword = keystoreProperties.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
            applicationIdSuffix = ".dev"
            versionNameSuffix = "-dev"

            // La app de desarrollo busca y abre la app Token de desarrollo.
            manifestPlaceholders["tokenPackage"] = "ve.gob.mppef.sirpefoffice.token.dev"
            buildConfigField(
                "String",
                "TOKEN_PACKAGE",
                "\"ve.gob.mppef.sirpefoffice.token.dev\"",
            )
            buildConfigField("String", "SVA_BASE_URL", "\"$effectiveDebugSva\"")
            buildConfigField("String", "SIRPEF_BASE_URL", "\"$effectiveDebugSirpef\"")
        }
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )

            manifestPlaceholders["tokenPackage"] = "ve.gob.mppef.sirpefoffice.token"
            buildConfigField(
                "String",
                "TOKEN_PACKAGE",
                "\"ve.gob.mppef.sirpefoffice.token\"",
            )
            buildConfigField("String", "SVA_BASE_URL", "\"$effectiveReleaseSva\"")
            buildConfigField("String", "SIRPEF_BASE_URL", "\"$effectiveReleaseSirpef\"")

            if (keystoreReady) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    sourceSets {
        getByName("release") {
            if (allowHttpRelease) {
                manifest.srcFile("src/release-http/AndroidManifest.xml")
                res.srcDir("src/release-http/res")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
        freeCompilerArgs += listOf(
            "-opt-in=androidx.compose.material3.ExperimentalMaterial3Api",
            "-opt-in=androidx.compose.foundation.ExperimentalFoundationApi",
        )
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

// Antes de generar un release, avisa si falta la firma o si una URL no es segura.
val releaseUrlErrors = buildList {
    if (!allowHttpRelease && !effectiveReleaseSva.startsWith("https://")) {
        add("SVA_BASE_URL debe usar https:// en release: $effectiveReleaseSva")
    }
    if (!allowHttpRelease && !effectiveReleaseSirpef.startsWith("https://")) {
        add("SIRPEF_BASE_URL debe usar https:// en release: $effectiveReleaseSirpef")
    }
    if (
        effectiveReleaseSirpef.contains("10.0.2.2") ||
        effectiveReleaseSirpef.contains("localhost") ||
        effectiveReleaseSirpef.contains("127.0.0.1")
    ) {
        add("SIRPEF_BASE_URL apunta a un servidor local en release: $effectiveReleaseSirpef")
    }
}
tasks.matching { it.name == "preReleaseBuild" }.configureEach {
    doFirst {
        if (!keystoreReady) {
            throw GradleException(
                "Falta keystore.properties en la raíz del repositorio. " +
                    "Ejecuta ./mobile/scripts/create-release-keystore.sh una sola vez.",
            )
        }
        if (releaseUrlErrors.isNotEmpty()) {
            throw GradleException(
                "URLs de release no válidas:\n" + releaseUrlErrors.joinToString("\n"),
            )
        }
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.fragment.ktx)
    implementation(libs.androidx.navigation.compose)
    implementation(libs.androidx.biometric)
    implementation(libs.androidx.datastore.preferences)

    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons)
    debugImplementation(libs.androidx.compose.ui.tooling)
    debugImplementation(libs.androidx.compose.ui.test.manifest)

    implementation(libs.retrofit)
    implementation(libs.retrofit.serialization)
    implementation(libs.okhttp)
    implementation(libs.okhttp.logging)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.zxing.core)
    implementation(libs.androidx.camera.core)
    implementation(libs.androidx.camera.camera2)
    implementation(libs.androidx.camera.lifecycle)
    implementation(libs.androidx.camera.view)
    implementation(platform(libs.firebase.bom))
    implementation(libs.firebase.messaging)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
    androidTestImplementation(libs.androidx.junit)
    androidTestImplementation(libs.androidx.espresso.core)
    androidTestImplementation(platform(libs.androidx.compose.bom))
    androidTestImplementation(libs.androidx.compose.ui.test.junit4)
}
