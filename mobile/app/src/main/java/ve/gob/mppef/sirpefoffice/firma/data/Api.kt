package ve.gob.mppef.sirpefoffice.firma.data

import android.os.Build
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonElement
import ve.gob.mppef.sirpefoffice.firma.BuildConfig
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.logging.HttpLoggingInterceptor
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory
import retrofit2.http.Body
import retrofit2.http.DELETE
import retrofit2.http.GET
import retrofit2.http.Header
import retrofit2.http.POST
import retrofit2.http.Path
import retrofit2.http.Query
import retrofit2.http.Streaming
import java.util.concurrent.TimeUnit

interface SvaApi {
    @POST("auth/login/mobile")
    suspend fun loginMobile(@Body body: SvaLoginRequest): SvaLoginResponse
}

interface SirpefApi {
    @POST("auth/mobile/local")
    suspend fun localLogin(@Body body: LocalLoginRequest): StoredSession

    @POST("auth/mobile/pair")
    suspend fun pairPreview(@Body body: MobilePairRequest): PairPreviewResponse

    @POST("auth/mobile/pair/confirm")
    suspend fun pairConfirm(@Body body: MobilePairConfirmRequest): StoredSession

    @POST("auth/mobile/login-challenge")
    suspend fun loginChallenge(@Body body: MobileLoginChallengeRequest): MobileLoginChallengeResponse

    @POST("auth/mobile/login")
    suspend fun login(@Body body: MobileLoginRequest): StoredSession

    @POST("auth/mobile/sva")
    suspend fun exchange(@Body body: MobileSvaRequest): StoredSession

    @POST("auth/mobile/refresh")
    suspend fun refresh(@Body body: RefreshRequest): StoredSession

    @POST("auth/mobile/logout")
    suspend fun logout(@Body body: RefreshRequest): JsonElement

    @GET("mobile/bootstrap")
    suspend fun bootstrap(): BootstrapResponse

    @GET("mobile/documents")
    suspend fun documents(
        @Query("scope") scope: String,
        @Query("q") query: String? = null,
        @Query("page") page: Int = 1,
        @Query("pageSize") pageSize: Int = 20,
    ): DocumentsResponse

    @GET("mobile/documents/{id}/preview-meta")
    suspend fun previewMeta(@Path("id") documentId: String): PreviewMeta

    @GET("documents/{id}/pdf")
    @Streaming
    suspend fun documentPdf(
        @Path("id") documentId: String,
        @Query("sealed") sealed: Int = 0,
    ): retrofit2.Response<okhttp3.ResponseBody>

    @POST("mobile/devices")
    suspend fun registerDevice(@Body body: DeviceRequest): DeviceResponse

    @GET("mobile/devices")
    suspend fun devices(): DevicesResponse

    @DELETE("mobile/devices/{id}")
    suspend fun revokeDevice(@Path("id") id: String): JsonElement

    @POST("documents/{id}/sign-challenge")
    suspend fun signChallenge(
        @Path("id") documentId: String,
        @Body body: ChallengeRequest,
    ): ChallengeResponse

    @POST("mobile/export-unlock/preview")
    suspend fun exportUnlockPreview(
        @Body body: ExportUnlockRequest,
    ): ExportUnlockPreview

    @POST("mobile/export-unlock")
    suspend fun exportUnlock(
        @Body body: ExportUnlockRequest,
    ): ExportUnlockResponse

    @GET("mobile/token/status")
    suspend fun tokenStatus(): TokenStatus

    @POST("mobile/token/device-challenge")
    suspend fun tokenDeviceChallenge(@Body body: TokenPurposeRequest): DeviceChallengeResponse

    @POST("mobile/token/pairing")
    suspend fun createTokenPairing(@Body body: DeviceProofRequest): PairingCodeResponse

    @POST("mobile/token/recovery-codes")
    suspend fun createRecoveryCodes(@Body body: DeviceProofRequest): RecoveryCodesResponse

    @POST("documents/{id}/sign-authorization")
    suspend fun signAuthorization(
        @Path("id") documentId: String,
        @Body body: SignAuthorizationRequest,
    ): SignAuthorizationResponse

    @POST("mobile/inbox/{id}/reject")
    suspend fun rejectMessage(
        @Path("id") messageId: String,
        @Body body: RejectRequest,
    ): RejectResponse

    @POST("mobile/inbox/{id}/annul")
    suspend fun annulMessage(
        @Path("id") messageId: String,
        @Body body: AnnulRequest,
    ): AnnulResponse

    @POST("documents/{id}/emergency-edit")
    suspend fun startEmergencyEdit(
        @Path("id") documentId: String,
        @Body body: EmergencyEditRequest,
    ): EmergencyEditResponse

    @POST("notifications/subscribe")
    suspend fun registerPushSubscription(
        @Body body: PushSubscriptionRequest,
    ): JsonElement

    @POST("notifications/unsubscribe")
    suspend fun unregisterPushSubscription(
        @Body body: Map<String, String>,
    ): JsonElement

    @POST("inbox/{id}/approve-and-sign")
    suspend fun approveAndSign(
        @Path("id") messageId: String,
        @Body body: ApproveAndSignRequest,
        @Header("X-Device-Id") deviceId: String,
    ): ApproveAndSignResponse

    @POST("documents/{id}/sign")
    suspend fun sign(
        @Path("id") documentId: String,
        @Body body: SignRequest,
        @Header("X-Device-Id") deviceId: String,
    ): SignResponse

    @GET("documents/{id}/certificate")
    suspend fun certificate(@Path("id") documentId: String): CertificateResponse

    @GET("documents/{id}/certificate.pdf")
    @Streaming
    suspend fun certificatePdf(@Path("id") documentId: String): okhttp3.ResponseBody
}

private class SessionInterceptor(
    private val store: SessionStore,
    private val onDeviceRevoked: () -> Unit,
    private val onSessionEnded: (String) -> Unit,
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request().newBuilder()
            .header("Accept", "application/json")
            .header("X-Client", "sirpefoffice-android")
            .header("X-Device-Id", store.deviceId)
            .header("User-Agent", "SirpefOfficeFirma/${BuildConfig.VERSION_NAME} (${Build.MODEL})")
            .apply {
                store.current?.let { header("Authorization", "Bearer ${it.accessToken}") }
            }
            .build()
        val response = chain.proceed(request)
        if (response.code == 401) {
            val body = runCatching { response.peekBody(4096).string() }.getOrNull()
            when {
                body?.contains("DEVICE_REVOKED") == true -> onDeviceRevoked()
                body?.contains("SESSION_IDLE") == true -> onSessionEnded("SESSION_IDLE")
                body?.contains("SESSION_REVOKED") == true -> onSessionEnded("SESSION_REVOKED")
                body?.contains("SESSION_EXPIRED") == true -> onSessionEnded("SESSION_EXPIRED")
                body?.contains("SESSION_REQUIRED") == true -> onSessionEnded("SESSION_REQUIRED")
            }
        }
        return response
    }
}

/**
 * Renueva la sesión nativa cuando el access token caduca. Usa un cliente
 * aparte para no entrar en el autenticador del cliente principal.
 */
private class SessionRefresher(
    private val baseUrl: String,
    private val store: SessionStore,
) {
    private val client = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .build()

    @Synchronized
    fun refresh(previousAccessToken: String?): StoredSession? {
        val current = store.current ?: return null
        if (previousAccessToken != null && current.accessToken != previousAccessToken) {
            return current
        }

        val body = ApiFactory.json.encodeToString(
            RefreshRequest(current.refreshToken),
        )
        val request = Request.Builder()
            .url("${baseUrl}auth/mobile/refresh")
            .header("Accept", "application/json")
            .header("X-Client", "sirpefoffice-android")
            .header("X-Device-Id", store.deviceId)
            .post(body.toRequestBody("application/json".toMediaType()))
            .build()

        return try {
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return null
                val text = response.body?.string() ?: return null
                val session = ApiFactory.json.decodeFromString<StoredSession>(text)
                store.save(session)
                session
            }
        } catch (_: Exception) {
            null
        }
    }
}

object ApiFactory {
    val json = kotlinx.serialization.json.Json {
        ignoreUnknownKeys = true
        explicitNulls = false
        coerceInputValues = true
        encodeDefaults = true
    }

    private val contentType = "application/json".toMediaType()

    fun sva(baseUrl: String): SvaApi {
        val client = OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .addInterceptor(logging())
            .build()
        return Retrofit.Builder()
            .baseUrl(normalizeBaseUrl(baseUrl))
            .client(client)
            .addConverterFactory(json.asConverterFactory(contentType))
            .build()
            .create(SvaApi::class.java)
    }

    fun sirpef(
        baseUrl: String,
        store: SessionStore,
        onDeviceRevoked: () -> Unit = {},
        onSessionEnded: (String) -> Unit = {},
    ): SirpefApi {
        val normalized = normalizeBaseUrl(baseUrl)
        val refresher = SessionRefresher(normalized, store)
        val client = OkHttpClient.Builder()
            .connectTimeout(30, TimeUnit.SECONDS)
            .readTimeout(90, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
            .authenticator { _, response ->
                if (response.code != 401) return@authenticator null
                if (response.priorResponse != null) return@authenticator null
                if (response.request.url.encodedPath.endsWith("/auth/mobile/refresh")) {
                    return@authenticator null
                }
                val previous = response.request.header("Authorization")
                    ?.removePrefix("Bearer ")
                val renewed = refresher.refresh(previous) ?: return@authenticator null
                response.request.newBuilder()
                    .header("Authorization", "Bearer ${renewed.accessToken}")
                    .build()
            }
            .addInterceptor(SessionInterceptor(store, onDeviceRevoked, onSessionEnded))
            .addInterceptor(logging())
            .build()
        return Retrofit.Builder()
            .baseUrl(normalized)
            .client(client)
            .addConverterFactory(json.asConverterFactory(contentType))
            .build()
            .create(SirpefApi::class.java)
    }

    private fun normalizeBaseUrl(value: String): String =
        if (value.endsWith("/")) value else "$value/"

    private fun logging(): HttpLoggingInterceptor =
        HttpLoggingInterceptor().apply {
            level = if (BuildConfig.DEBUG) {
                HttpLoggingInterceptor.Level.BASIC
            } else {
                HttpLoggingInterceptor.Level.NONE
            }
        }
}
