package com.unrealjune.irohlocation.widget

import android.graphics.Bitmap
import uniffi.iroh_location.WidgetMap

/**
 * A widget map's picture, from what the core hands over for it.
 *
 * The core no longer draws: a [WidgetMap] is a request (`request`, JSON) and the map tiles
 * it shows (`tiles`, SCG1), and the picture is made from those by the app's own map code,
 * the renderer in `modules/iroh-location/cpp/widget-map` running the bundle of
 * `src/features/map/widget`. iOS runs it (`ios/widget/WidgetMapBridge.mm`). Android does not
 * have it yet: until it is built into this module (JNI over `sc::widgetmap::Renderer`, and
 * the bundle compiled by `scripts/build-widget-map.sh` into the assets), a map has no
 * picture here and a widget shows its panel, markers and text without one.
 */
internal object WidgetMapPicture {
  fun draw(map: WidgetMap): Bitmap? = null
}
