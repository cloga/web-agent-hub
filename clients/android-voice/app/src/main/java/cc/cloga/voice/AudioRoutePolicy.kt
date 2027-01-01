package cc.cloga.voice

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

enum class RouteDecision { WAIT, HEADSET, PHONE }
enum class CaptureDecision { READ, DISCARD, RETRY, FALLBACK }

class CaptureWindow(private val bluetooth: Boolean, private val started: Long) {
    private var first = true

    fun frame(now: Long, routedBluetooth: Boolean?): CaptureDecision {
        if (routedBluetooth == bluetooth) {
            first = false
            return CaptureDecision.READ
        }
        // Device selection and AudioRecord routing complete asynchronously. Discard
        // unconfirmed input, including stale SCO frames during phone fallback.
        if (first && now - started < 450) return CaptureDecision.DISCARD
        return if (bluetooth) CaptureDecision.FALLBACK else CaptureDecision.RETRY
    }
}

object AudioRoutePolicy {
    const val TIMEOUT_MS = 1200L

    fun tryBluetooth(enabled: Boolean, permitted: Boolean) = enabled && permitted

    suspend fun capturePhone(fallback: Boolean, record: suspend (phoneOnly: Boolean) -> Unit): Nothing {
        // A normal return means the route never settled. Release before reopening once.
        try {
            record(fallback)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: IllegalStateException) {
            // The first recorder can be invalidated while SCO is tearing down.
        } catch (_: IllegalArgumentException) {
            // A preferred input disappeared during the profile switch.
        }
        delay(80)
        record(true)
        error("Microphone route did not settle")
    }

    fun decide(accepted: Boolean, confirmed: Boolean, elapsedMs: Long) = when {
        !accepted || elapsedMs >= TIMEOUT_MS -> RouteDecision.PHONE
        confirmed -> RouteDecision.HEADSET
        else -> RouteDecision.WAIT
    }
}
