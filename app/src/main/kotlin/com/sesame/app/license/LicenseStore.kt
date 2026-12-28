package com.sesame.app.license

import android.content.Context
import androidx.core.content.edit

data class StoredLicense(
    val key: String,
    val expiresAt: Long?,
    val note: String?,
    val lastVerifiedAt: Long,
)

/**
 * Persists the activated key so launch-time verification can re-check it online.
 * It intentionally does not store an offline "bypass" flag.
 */
class LicenseStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun load(): StoredLicense? {
        val key = prefs.getString(KEY_VALUE, null)?.trim()?.uppercase().orEmpty()
        if (key.isEmpty()) return null
        val expiresAt = if (prefs.contains(KEY_EXPIRES_AT)) prefs.getLong(KEY_EXPIRES_AT, 0L) else null
        val note = prefs.getString(KEY_NOTE, null)?.takeIf { it.isNotBlank() }
        val lastVerifiedAt = prefs.getLong(KEY_LAST_VERIFIED_AT, 0L)
        return StoredLicense(
            key = key,
            expiresAt = expiresAt,
            note = note,
            lastVerifiedAt = lastVerifiedAt,
        )
    }

    fun save(key: String, expiresAt: Long?, note: String?, verifiedAt: Long = System.currentTimeMillis()) {
        val normalized = normalizeKey(key)
        prefs.edit {
            putString(KEY_VALUE, normalized)
            if (expiresAt != null) {
                putLong(KEY_EXPIRES_AT, expiresAt)
            } else {
                remove(KEY_EXPIRES_AT)
            }
            if (!note.isNullOrBlank()) {
                putString(KEY_NOTE, note)
            } else {
                remove(KEY_NOTE)
            }
            putLong(KEY_LAST_VERIFIED_AT, verifiedAt)
        }
    }

    fun clear() {
        prefs.edit {
            remove(KEY_VALUE)
            remove(KEY_EXPIRES_AT)
            remove(KEY_NOTE)
            remove(KEY_LAST_VERIFIED_AT)
        }
    }

    companion object {
        private const val PREFS_NAME = "sesame_license"
        private const val KEY_VALUE = "license_key"
        private const val KEY_EXPIRES_AT = "expires_at"
        private const val KEY_NOTE = "note"
        private const val KEY_LAST_VERIFIED_AT = "last_verified_at"

        fun normalizeKey(raw: String): String =
            raw.trim().uppercase().replace(Regex("\\s+"), "")
    }
}
