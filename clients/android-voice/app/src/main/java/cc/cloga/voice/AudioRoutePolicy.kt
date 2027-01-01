package cc.cloga.voice

enum class RouteDecision { WAIT, HEADSET, PHONE }

object AudioRoutePolicy {
    const val TIMEOUT_MS = 1200L

    fun tryBluetooth(enabled: Boolean, permitted: Boolean) = enabled && permitted

    fun decide(accepted: Boolean, confirmed: Boolean, elapsedMs: Long) = when {
        !accepted || elapsedMs >= TIMEOUT_MS -> RouteDecision.PHONE
        confirmed -> RouteDecision.HEADSET
        else -> RouteDecision.WAIT
    }
}
