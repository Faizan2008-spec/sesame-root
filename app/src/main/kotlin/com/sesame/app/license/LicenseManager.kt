package com.sesame.app.license

import android.content.Context
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

enum class LicensePhase {
    Checking,
    Locked,
    Unlocked,
}

sealed interface LicenseError {
    data object EmptyKey : LicenseError
    data object NotConfigured : LicenseError
    data class Rejected(val message: String) : LicenseError
    data class Network(val detail: String) : LicenseError
}

data class LicenseUiState(
    val phase: LicensePhase = LicensePhase.Checking,
    val deviceId: String = "",
    val keyInput: String = "",
    val busy: Boolean = false,
    val error: LicenseError? = null,
    val expiresAt: Long? = null,
    val note: String? = null,
    val serverConfigured: Boolean = false,
)

/**
 * Coordinates launch-time online verification, manual key activation, and
 * single-device HWID persistence.
 */
class LicenseManager(
    context: Context,
    apiBaseUrl: String,
) {
    private val appContext = context.applicationContext
    private val store = LicenseStore(appContext)
    private val apiClient = LicenseApiClient(apiBaseUrl)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private val deviceId: String = DeviceHwid.get(appContext)
    private val serverConfigured: Boolean = LicenseApiClient.normalizeVerifyUrl(apiBaseUrl) != null

    private val _state = MutableStateFlow(
        LicenseUiState(
            phase = LicensePhase.Checking,
            deviceId = deviceId,
            keyInput = store.load()?.key.orEmpty(),
            serverConfigured = serverConfigured,
        ),
    )
    val state: StateFlow<LicenseUiState> = _state.asStateFlow()

    private var launchCheckStarted = false

    fun verifyOnLaunch() {
        if (launchCheckStarted) return
        launchCheckStarted = true

        val saved = store.load()
        if (saved == null) {
            _state.update {
                it.copy(
                    phase = LicensePhase.Locked,
                    busy = false,
                    error = if (serverConfigured) null else LicenseError.NotConfigured,
                )
            }
            return
        }

        if (!serverConfigured) {
            _state.update {
                it.copy(
                    phase = LicensePhase.Locked,
                    busy = false,
                    keyInput = saved.key,
                    error = LicenseError.NotConfigured,
                )
            }
            return
        }

        _state.update {
            it.copy(
                phase = LicensePhase.Checking,
                busy = true,
                keyInput = saved.key,
                error = null,
            )
        }
        runVerify(saved.key, clearOnReject = true)
    }

    fun onKeyInputChange(value: String) {
        _state.update {
            it.copy(
                keyInput = value,
                error = if (it.error == LicenseError.EmptyKey) null else it.error,
            )
        }
    }

    fun submitKey() {
        val current = _state.value
        if (current.busy) return

        val key = LicenseStore.normalizeKey(current.keyInput)
        if (key.isEmpty()) {
            _state.update { it.copy(phase = LicensePhase.Locked, error = LicenseError.EmptyKey) }
            return
        }
        if (!serverConfigured) {
            _state.update { it.copy(phase = LicensePhase.Locked, error = LicenseError.NotConfigured) }
            return
        }

        _state.update {
            it.copy(
                keyInput = key,
                busy = true,
                error = null,
            )
        }
        runVerify(key, clearOnReject = true)
    }

    private fun runVerify(key: String, clearOnReject: Boolean) {
        scope.launch {
            val result = withContext(Dispatchers.IO) {
                apiClient.verify(key, deviceId)
            }
            when (result) {
                is LicenseVerifyResult.Valid -> {
                    store.save(key = key, expiresAt = result.expiresAt, note = result.note)
                    _state.update {
                        it.copy(
                            phase = LicensePhase.Unlocked,
                            busy = false,
                            error = null,
                            expiresAt = result.expiresAt,
                            note = result.note,
                        )
                    }
                }

                is LicenseVerifyResult.Rejected -> {
                    if (clearOnReject) store.clear()
                    _state.update {
                        it.copy(
                            phase = LicensePhase.Locked,
                            busy = false,
                            error = LicenseError.Rejected(result.message),
                        )
                    }
                }

                is LicenseVerifyResult.NetworkError -> {
                    // Keep saved key intact so the user can retry once online.
                    _state.update {
                        it.copy(
                            phase = LicensePhase.Locked,
                            busy = false,
                            error = LicenseError.Network(result.message),
                        )
                    }
                }

                LicenseVerifyResult.NotConfigured -> {
                    _state.update {
                        it.copy(
                            phase = LicensePhase.Locked,
                            busy = false,
                            error = LicenseError.NotConfigured,
                        )
                    }
                }
            }
        }
    }

    companion object {
        const val GET_KEY_URL = "https://t.me/strangexcheats1"
    }
}
