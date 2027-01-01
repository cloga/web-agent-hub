package cc.cloga.voice

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class AudioRoutePolicyTest {
    @Test fun permissionAndPreferenceGateHeadsetSelection() {
        assertFalse(AudioRoutePolicy.tryBluetooth(false, true))
        assertFalse(AudioRoutePolicy.tryBluetooth(true, false))
        assertTrue(AudioRoutePolicy.tryBluetooth(true, true))
    }

    @Test fun confirmedRouteWinsBeforeDeadlineOtherwiseUsePhone() {
        assertEquals(RouteDecision.WAIT, AudioRoutePolicy.decide(true, false, 1199))
        assertEquals(RouteDecision.HEADSET, AudioRoutePolicy.decide(true, true, 1199))
        assertEquals(RouteDecision.PHONE, AudioRoutePolicy.decide(true, false, 1200))
        assertEquals(RouteDecision.PHONE, AudioRoutePolicy.decide(false, false, 1))
        assertEquals(RouteDecision.PHONE, AudioRoutePolicy.decide(true, true, 1500))
    }

    @Test fun lateConfirmationStillHasTimeToDeliverFirstFrame() {
        assertEquals(RouteDecision.HEADSET, AudioRoutePolicy.decide(true, true, 1199))
        val headset = CaptureWindow(bluetooth = true, started = 1199)
        assertEquals(CaptureDecision.DISCARD, headset.frame(1259, null))
        assertEquals(CaptureDecision.READ, headset.frame(1319, true))
        assertEquals(CaptureDecision.FALLBACK, headset.frame(1379, false))
        val slow = CaptureWindow(bluetooth = true, started = 1199)
        assertEquals(CaptureDecision.FALLBACK, slow.frame(2200, false))
    }

    @Test fun staleScoFramesCannotEscapeDuringPhoneRecovery() {
        val phone = CaptureWindow(bluetooth = false, started = 1200)
        assertEquals(CaptureDecision.DISCARD, phone.frame(1260, true))
        assertEquals(CaptureDecision.DISCARD, phone.frame(1320, null))
        assertEquals(CaptureDecision.READ, phone.frame(1380, false))
        assertEquals(CaptureDecision.RETRY, phone.frame(1440, true))
    }

    @Test fun lingeringScoRequiresBoundedRecorderRestart() {
        val phone = CaptureWindow(bluetooth = false, started = 100)
        assertEquals(CaptureDecision.RETRY, phone.frame(1100, true))
        val calls = mutableListOf<Boolean>()
        assertThrows(IllegalStateException::class.java) {
            runBlocking {
                AudioRoutePolicy.capturePhone(false) { phoneOnly ->
                    calls.add(phoneOnly)
                    if (!phoneOnly) error("Profile changing")
                }
            }
        }
        assertEquals(listOf(false, true), calls)
    }

    @Test fun releaseDuringFallbackNeverReopensTheMic() {
        var attempts = 0
        assertThrows(CancellationException::class.java) {
            runBlocking {
                AudioRoutePolicy.capturePhone(true) {
                    attempts++
                    throw CancellationException("Released")
                }
            }
        }
        assertEquals(1, attempts)
    }
}
