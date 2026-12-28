package com.sesame.app.license

import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL

sealed interface LicenseVerifyResult {
    data class Valid(
        val expiresAt: Long?,
        val note: String?,
    ) : LicenseVerifyResult

    data class Rejected(
        val code: String,
        val message: String,
    ) : LicenseVerifyResult

    data class NetworkError(
        val message: String,
    ) : LicenseVerifyResult

    data object NotConfigured : LicenseVerifyResult
}

/**
 * Minimal HTTPS client using Android platform HttpURLConnection + org.json.
 * Zero extra dependencies and safe under R8 release optimization.
 */
class LicenseApiClient(
    private val baseUrl: String,
) {
    fun verify(key: String, hwid: String): LicenseVerifyResult {
        val verifyUrl = normalizeVerifyUrl(baseUrl) ?: return LicenseVerifyResult.NotConfigured
        if (!verifyUrl.startsWith("https://", ignoreCase = true)) {
            return LicenseVerifyResult.NetworkError("License server URL must use HTTPS")
        }

        val normalizedKey = LicenseStore.normalizeKey(key)
        val payload = JSONObject()
            .put("key", normalizedKey)
            .put("hwid", hwid.trim().uppercase())
            .toString()

        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(verifyUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                doOutput = true
                useCaches = false
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                setRequestProperty("Accept", "application/json")
            }

            connection.outputStream.use { out ->
                out.write(payload.toByteArray(Charsets.UTF_8))
                out.flush()
            }

            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val body = stream?.let {
                BufferedReader(InputStreamReader(it, Charsets.UTF_8)).use(BufferedReader::readText)
            }.orEmpty()

            parseResponse(code, body)
        } catch (e: Exception) {
            val detail = e.message?.takeIf { it.isNotBlank() } ?: e::class.java.simpleName
            LicenseVerifyResult.NetworkError(detail)
        } finally {
            connection?.disconnect()
        }
    }

    companion object {
        private const val CONNECT_TIMEOUT_MS = 10_000
        private const val READ_TIMEOUT_MS = 12_000

        fun normalizeVerifyUrl(raw: String): String? {
            val trimmed = raw.trim().trimEnd('/')
            if (trimmed.isEmpty()) return null
            return if (trimmed.endsWith("/verify")) trimmed else "$trimmed/verify"
        }

        fun parseResponse(httpCode: Int, rawBody: String): LicenseVerifyResult {
            val json = runCatching { JSONObject(rawBody) }.getOrNull()
                ?: return LicenseVerifyResult.NetworkError("Invalid server response (HTTP $httpCode)")

            val valid = json.optBoolean("valid", false)
            if (httpCode in 200..299 && valid) {
                val expiresAt = if (json.has("expiresAt") && !json.isNull("expiresAt")) {
                    json.optLong("expiresAt").takeIf { it > 0L }
                } else {
                    null
                }
                val note = if (json.has("note") && !json.isNull("note")) {
                    json.optString("note").takeIf { it.isNotBlank() }
                } else {
                    null
                }
                return LicenseVerifyResult.Valid(expiresAt = expiresAt, note = note)
            }

            val errorCode = json.optString("code", "rejected").ifBlank { "rejected" }
            val errorMessage = json.optString("message", "").ifBlank {
                "License rejected (HTTP $httpCode)"
            }
            return LicenseVerifyResult.Rejected(code = errorCode, message = errorMessage)
        }
    }
}
