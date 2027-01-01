package cc.cloga.voice

import cc.cloga.voice.TurnState.*
import org.junit.Assert.*
import org.junit.Test

class PttTurnStateMachineTest {
    private val turn = PttTurnStateMachine()

    @Test fun shortPressSendsNothingAndReleaseDuringRoutingIsSafe() {
        assertFalse(turn.press(0))
        turn.connected()
        assertTrue(turn.press(100))
        assertFalse(turn.canStream(349))
        assertFalse(turn.release())
        assertEquals(IDLE, turn.state)
        assertTrue(turn.press(400))
        assertFalse(turn.release())
        assertFalse(turn.canStream(1800))
    }

    @Test fun oneManualTurnAndPlaybackDrain() {
        turn.connected()
        assertTrue(turn.press(0))
        assertFalse(turn.press(120))
        assertTrue(turn.canStream(250))
        assertTrue(turn.release())
        assertEquals(THINKING, turn.state)
        assertFalse(turn.release())
        turn.speechStarted()
        turn.speechStarted()
        turn.done()
        assertFalse(turn.speechStarted())
        turn.speechDrained()
        assertEquals(SPEAKING, turn.state)
        turn.speechDrained()
        assertEquals(IDLE, turn.state)
    }

    @Test fun cancelAndDisconnectIgnoreLateEvents() {
        turn.connected()
        turn.press(10)
        assertTrue(turn.canStream(500))
        assertTrue(turn.cancel())
        turn.speechStarted()
        assertEquals(IDLE, turn.state)
        turn.press(600)
        turn.canStream(900)
        turn.release()
        turn.speechStarted()
        assertTrue(turn.cancel())
        turn.disconnected()
        turn.done()
        turn.speechDrained()
        assertEquals(DISCONNECTED, turn.state)
        turn.connected()
        assertEquals(IDLE, turn.state)
    }
}
