package com.unrealjune.irohlocation

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MovingCadenceTest {
  @Test
  fun `no speed up to a cruising airliner's skips a hex between positions`() {
    for (mps in 1..260) {
      val gapM = mps * MovingCadence.intervalFor(mps.toFloat()) / 1000.0
      assertTrue("$mps m/s leaves $gapM m between positions", gapM <= 260.0)
    }
  }

  @Test
  fun `a walk keeps the one-minute request`() {
    val cadence = MovingCadence()
    assertFalse(cadence.observe(1.4f, 0L))
    assertFalse(cadence.observe(null, 60_000L))
    assertEquals(MovingCadence.SLOW_INTERVAL_MS, cadence.intervalMs)
  }

  @Test
  fun `speeding up applies at once`() {
    val cadence = MovingCadence()
    assertTrue(cadence.observe(30f, 0L))
    assertEquals(5_000L, cadence.intervalMs)
    assertTrue(cadence.observe(230f, 1_000L))
    assertEquals(1_000L, cadence.intervalMs)
  }

  @Test
  fun `slowing down waits, and a red light does not re-make the request`() {
    val cadence = MovingCadence()
    cadence.observe(30f, 0L)
    assertFalse(cadence.observe(0.5f, 60_000L))
    assertFalse(cadence.observe(30f, 90_000L))
    assertFalse(cadence.observe(0.5f, 90_000L + MovingCadence.HOLD_MS - 1))
    assertTrue(cadence.observe(0.5f, 90_000L + MovingCadence.HOLD_MS))
    assertEquals(MovingCadence.SLOW_INTERVAL_MS, cadence.intervalMs)
  }

  @Test
  fun `nothing is held back while the app is on screen`() {
    for (mps in listOf(0f, 1.4f, 5f, 30f, 60f, 230f)) {
      val cadence = MovingCadence()
      cadence.observe(mps, 0L)
      val request = cadence.request(onScreen = true)
      assertEquals(0L, request.maxDelayMs)
      assertTrue(request.intervalMs <= MovingCadence.ON_SCREEN_INTERVAL_MS)
      assertTrue(request.intervalMs <= cadence.intervalMs)
    }
  }

  @Test
  fun `off screen a drive is batched and a walk is not`() {
    val cadence = MovingCadence()
    assertEquals(
      MovingCadence.Request(MovingCadence.SLOW_INTERVAL_MS, 0L),
      cadence.request(onScreen = false),
    )
    cadence.observe(30f, 0L)
    assertEquals(
      MovingCadence.Request(5_000L, MovingCadence.BATCH_DELAY_MS),
      cadence.request(onScreen = false),
    )
  }

  @Test
  fun `silence relaxes the request once`() {
    val cadence = MovingCadence()
    cadence.observe(30f, 0L)
    assertTrue(cadence.reset())
    assertFalse(cadence.reset())
    assertEquals(MovingCadence.SLOW_INTERVAL_MS, cadence.intervalMs)
  }
}
