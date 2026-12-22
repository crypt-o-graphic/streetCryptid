package com.unrealjune.irohlocation

/**
 * How often a moving phone asks for a position: often enough to put one in every exploration hex
 * it crosses, and no oftener.
 *
 * It was one a minute at any speed. A res-9 hex is about 350 m across, so that is right for a walk
 * and wrong for anything faster: a car skipped about four hexes in five, and on 2026-12-21 a
 * Pixel 10 on a plane received 4 positions in the five minutes an iPhone 16 Pro Max in the same
 * cabin received 175. iOS asks by distance, so it never had the problem (`applyMovingCadence`).
 *
 * Every tier's interval keeps its fastest phone to about 250 m between positions. A faster phone
 * moves up at once; a slower one moves down only after [HOLD_MS], so a red light does not re-make
 * the request twice. Pure, so it is tested without a device (`MovingCadenceTest`).
 */
internal class MovingCadence {
  var intervalMs: Long = SLOW_INTERVAL_MS
    private set

  /** When a position last justified the current interval. */
  private var warrantedAtMs = 0L

  /**
   * The request to make: how often, past what distance, and how late the provider may deliver.
   * [policyDistanceM] is the sampling policy's distance filter.
   *
   * Off screen nobody is watching, so fast positions may wait in a batch and spare the CPU. On
   * screen the map draws the marker and the hexes from each delivery, and a batch is a map that
   * stands still for a minute and then jumps, so nothing is held and even a walk is sampled often
   * enough to be seen moving. The distance filter narrows with speed the way iOS's does
   * (`applyMovingCadence`): at 50 m a walk moves the marker once in 36 s. Only on screen, because
   * a phone with no activity recognition is judged stopped by ten minutes without a delivery, and
   * a narrow filter lets GPS wander in a pocket put that off.
   */
  fun request(onScreen: Boolean, policyDistanceM: Float): Request =
    when {
      onScreen ->
        Request(
          minOf(intervalMs, ON_SCREEN_INTERVAL_MS),
          minOf(onScreenDistanceM(), policyDistanceM),
          0L,
        )
      intervalMs < BATCH_DELAY_MS -> Request(intervalMs, policyDistanceM, BATCH_DELAY_MS)
      else -> Request(intervalMs, policyDistanceM, 0L)
    }

  /** By the speed tier in force, so it changes no oftener than the interval does. */
  private fun onScreenDistanceM(): Float =
    when {
      intervalMs >= SLOW_INTERVAL_MS -> 20f
      intervalMs >= CYCLING_INTERVAL_MS -> 30f
      else -> 50f
    }

  data class Request(val intervalMs: Long, val distanceM: Float, val maxDelayMs: Long)

  /** Fold in the speed just observed (null: unknown). True when the request has to be re-made. */
  fun observe(speedMps: Float?, nowMs: Long): Boolean {
    val wanted = speedMps?.let(::intervalFor) ?: SLOW_INTERVAL_MS
    if (wanted > intervalMs && nowMs - warrantedAtMs < HOLD_MS) return false
    warrantedAtMs = nowMs
    if (wanted == intervalMs) return false
    intervalMs = wanted
    return true
  }

  /** Nothing is being delivered, so nothing justifies a fast request. True when it changed. */
  fun reset(): Boolean {
    warrantedAtMs = 0L
    if (intervalMs == SLOW_INTERVAL_MS) return false
    intervalMs = SLOW_INTERVAL_MS
    return true
  }

  companion object {
    /** Walking pace and unknown speeds. Three metres a second for a minute is half a hex. */
    const val SLOW_INTERVAL_MS = 60_000L

    /** Running and cycling. */
    const val CYCLING_INTERVAL_MS = 20_000L

    /** The slowest request while the app is on screen. */
    const val ON_SCREEN_INTERVAL_MS = 5_000L

    /** How long positions may be held off screen, for any request faster than this. */
    const val BATCH_DELAY_MS = 60_000L

    /** How long a phone must stay slower before its request is relaxed. */
    const val HOLD_MS = 2 * 60_000L

    fun intervalFor(speedMps: Float): Long =
      when {
        speedMps < 3f -> SLOW_INTERVAL_MS
        speedMps < 8f -> CYCLING_INTERVAL_MS
        speedMps < 40f -> 5_000L
        speedMps < 100f -> 2_000L
        else -> 1_000L
      }
  }
}
