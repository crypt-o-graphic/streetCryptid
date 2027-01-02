package com.unrealjune.irohlocation.widget

import android.graphics.Bitmap
import android.os.Debug
import android.os.SystemClock
import android.util.Log
import java.nio.ByteBuffer
import uniffi.iroh_location.WidgetMap
import uniffi.iroh_location.drawWidgetMap

/**
 * A widget map's picture, from what the core hands over for it.
 *
 * A [WidgetMap] is a request (`request`, JSON) and the map tiles it shows (`tiles`, SCG1),
 * and the core draws the picture from those with the renderer the app's own map uses
 * (`draw_widget_map`, `rust/src/widget_picture.rs`). Nothing else is loaded for it: no
 * JavaScript runtime, no Skia of our own.
 *
 * As on iOS: one map at a time, and a map's tiles let go as soon as it is drawn. Never call
 * it on the main thread.
 */
internal object WidgetMapPicture {
  private const val TAG = "sc-widget"

  /** What a pass of draws cost; [end] returns it and starts the next one's. */
  class Pass {
    var drawn = 0
    var failed = 0
    var tileBytes = 0L
    var drawMicros = 0L
    /** The native heap at its largest right after a draw, in bytes. */
    var heapPeak = 0L
    /** Each map drawn: which ask it answers, its size in pixels and the milliseconds it took. */
    val maps = ArrayList<String>()
  }

  private var pass = Pass()

  /**
   * Draws [map] and lets its tiles go. `null` when the map was asked for without a picture
   * or could not be drawn (the reason is logged): the widget then shows its panel, markers
   * and words without one.
   */
  @Synchronized
  fun draw(map: WidgetMap): Bitmap? {
    val tiles = map.tiles
    map.tiles = emptyList()
    if (map.width == 0u || map.height == 0u || map.request.isEmpty()) return null
    pass.tileBytes += tiles.sumOf { it.size.toLong() }
    val began = SystemClock.elapsedRealtimeNanos()
    val picture =
      runCatching {
          drawWidgetMap(map.request, tiles)?.let { drawn ->
            val (width, height) = drawn.width.toInt() to drawn.height.toInt()
            if (width <= 0 || height <= 0 || drawn.rgba.size != width * height * 4) return@let null
            // RGBA in memory order is what ARGB_8888 stores, and every pixel is opaque.
            Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).apply {
              copyPixelsFromBuffer(ByteBuffer.wrap(drawn.rgba))
            }
          }
        }
        .onFailure { Log.w(TAG, "map draw_failed ${it.javaClass.simpleName}") }
        .getOrNull()
    val micros = (SystemClock.elapsedRealtimeNanos() - began) / 1000
    pass.drawMicros += micros
    pass.heapPeak = maxOf(pass.heapPeak, Debug.getNativeHeapAllocatedSize())
    if (picture == null) pass.failed++ else pass.drawn++
    pass.maps += "ask${map.ask}:${map.width}x${map.height}:${tiles.size}t:${micros / 1000}ms"
    return picture
  }

  /** Says what the pass cost, and starts the next one's count. */
  @Synchronized fun end(): Pass = pass.also { pass = Pass() }
}
