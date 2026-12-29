package com.unrealjune.irohlocation.widget

import android.content.Context
import android.content.res.AssetManager
import android.graphics.Bitmap
import android.os.Debug
import android.util.Log
import uniffi.iroh_location.WidgetMap

/**
 * A widget map's picture, from what the core hands over for it.
 *
 * The core does not draw: a [WidgetMap] is a request (`request`, JSON) and the map tiles it
 * shows (`tiles`, SCG1), and the picture is made from those by the app's own map code, the
 * renderer in `modules/iroh-location/cpp/widget-map` running the bundle of
 * `src/features/map/widget` on a Hermes runtime of its own. No React Native is started or
 * needed: `libscwidgetmap.so` (`src/main/cpp`) links the app's Hermes and its own CPU Skia,
 * and the bundle is this module's `widget-map.hbc` asset, compiled by the build
 * (`buildWidgetMapBundle`).
 *
 * As on iOS (`ios/widget/WidgetMapBridge.mm`): one map at a time, a map's tiles let go as
 * soon as it is drawn, and the runtime ended when a pass is over ([end]). Never call it on
 * the main thread.
 */
internal object WidgetMapPicture {
  private const val TAG = "sc-widget"
  private const val BUNDLE = "widget-map.hbc"

  private val loaded: Boolean by lazy {
    runCatching { System.loadLibrary("scwidgetmap") }
      .onFailure { Log.w(TAG, "map library_failed ${it.javaClass.simpleName}") }
      .isSuccess
  }

  /** What a pass of draws cost; [end] returns it and starts the next one's. */
  class Pass {
    var drawn = 0
    var failed = 0
    var tileBytes = 0L
    var engineMicros = 0L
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
  fun draw(context: Context, map: WidgetMap): Bitmap? {
    val tiles = map.tiles
    map.tiles = emptyList()
    if (map.width == 0u || map.height == 0u || map.request.isEmpty() || !loaded) return null
    pass.tileBytes += tiles.sumOf { it.size.toLong() }
    val timings = LongArray(2)
    val picture =
      runCatching {
          nativeDraw(context.applicationContext.assets, BUNDLE, map.request, tiles.toTypedArray(), timings)
        }
        .getOrNull()
    pass.engineMicros += timings[0]
    pass.drawMicros += timings[1]
    pass.heapPeak = maxOf(pass.heapPeak, Debug.getNativeHeapAllocatedSize())
    if (picture == null) pass.failed++ else pass.drawn++
    pass.maps += "ask${map.ask}:${map.width}x${map.height}:${tiles.size}t:${timings[1] / 1000}ms"
    return picture
  }

  /**
   * Ends the runtime, whose heap a process has no use for between passes, and says what the
   * pass cost.
   */
  @Synchronized
  fun end(): Pass {
    if (loaded) runCatching { nativeEnd() }
    return pass.also { pass = Pass() }
  }

  private external fun nativeDraw(
    assets: AssetManager,
    bundle: String,
    request: String,
    tiles: Array<ByteArray>,
    timings: LongArray,
  ): Bitmap?

  private external fun nativeEnd()
}
