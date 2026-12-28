package com.sesame.app.license

import android.annotation.SuppressLint
import android.content.Context
import android.os.Build
import android.provider.Settings
import java.security.MessageDigest

/**
 * Computes a stable, privacy-preserving per-device ID used to bind a license
 * key to a single Android installation.
 */
object DeviceHwid {
    private const val DOMAIN_SEPARATOR = "sesame-license-hwid-v1"

    @SuppressLint("HardwareIds")
    fun get(context: Context): String {
        val androidId = runCatching {
            Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID)
        }.getOrNull().orEmpty().ifBlank { "unknown-android-id" }

        val seed = buildString {
            append(DOMAIN_SEPARATOR)
            append('|')
            append(androidId)
            append('|')
            append(Build.BRAND.orEmpty())
            append('|')
            append(Build.DEVICE.orEmpty())
            append('|')
            append(Build.HARDWARE.orEmpty())
        }

        val digest = MessageDigest.getInstance("SHA-256")
            .digest(seed.toByteArray(Charsets.UTF_8))

        val hex = buildString(16) {
            for (i in 0 until 8) {
                append("%02X".format(digest[i]))
            }
        }
        return "${hex.substring(0, 4)}-${hex.substring(4, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}"
    }
}
