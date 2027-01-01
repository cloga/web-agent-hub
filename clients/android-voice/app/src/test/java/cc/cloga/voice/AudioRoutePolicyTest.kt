package cc.cloga.voice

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
}
