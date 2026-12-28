package com.unrealjune.irohlocation.widget

import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import android.os.Build
import android.text.TextPaint
import android.text.TextUtils
import java.nio.ByteBuffer
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin
import uniffi.iroh_location.FriendPosition
import uniffi.iroh_location.WidgetFriend
import uniffi.iroh_location.WidgetMap

/**
 * The colours a widget is drawn in: Material You from the wallpaper on Android 12+, a fixed
 * lavender before it.
 */
internal class WidgetPalette(
  val dark: Boolean,
  val surface: Int,
  val onSurface: Int,
  val secondary: Int,
  val primary: Int,
  val primaryContainer: Int,
) {
  companion object {
    fun isNight(context: Context): Boolean =
      (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES

    fun of(context: Context, dark: Boolean): WidgetPalette {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        fun c(id: Int) = context.getColor(id)
        return if (dark) {
          WidgetPalette(
            dark = true,
            surface = c(android.R.color.system_neutral1_900),
            onSurface = c(android.R.color.system_neutral1_50),
            secondary = c(android.R.color.system_neutral2_200),
            primary = c(android.R.color.system_accent1_200),
            primaryContainer = c(android.R.color.system_accent1_700),
          )
        } else {
          WidgetPalette(
            dark = false,
            surface = c(android.R.color.system_neutral1_50),
            onSurface = c(android.R.color.system_neutral1_900),
            secondary = c(android.R.color.system_neutral2_700),
            primary = c(android.R.color.system_accent1_600),
            primaryContainer = c(android.R.color.system_accent1_100),
          )
        }
      }
      return if (dark) {
        WidgetPalette(
          true,
          0xFF1E1730.toInt(),
          0xFFEDE5FF.toInt(),
          0xFFB7AAD3.toInt(),
          0xFFC9B8FF.toInt(),
          0xFF4A3A8A.toInt(),
        )
      } else {
        WidgetPalette(
          false,
          0xFFF6F0FF.toInt(),
          0xFF1D1533.toInt(),
          0xFF55496F.toInt(),
          0xFF6B4FC8.toInt(),
          0xFFDDD0FF.toInt(),
        )
      }
    }
  }
}

/**
 * Someone a friends widget shows. [position] is `null` for a chosen friend nothing has been
 * heard from yet: they are still drawn, from the roster, and never replaced by someone else.
 */
internal class WidgetPerson(
  val name: String,
  val sigil: String,
  val color: String,
  val place: String?,
  val position: FriendPosition?,
)

internal fun WidgetFriend.person() = WidgetPerson(name, sigil, color, place, position)

/** What a friend's shape says about them. The app's rules: `social/core/presence.ts`. */
internal enum class WidgetPresence(val label: String) {
  LIVE("Here now"),
  RECENT("Recently"),
  PARKED("Parked"),
  NO_SIGNAL("No GPS signal"),
  OUT_OF_CONTACT("Out of contact"),
  UNKNOWN("");

  companion object {
    private const val FIX_STATE_PARKED = 2
    private const val FIX_STATE_NO_FIX = 3
    private const val LIVE_WINDOW_MS = 15 * 60 * 1000L
    private const val MOVING_SILENCE_MS = 2 * 60 * 60 * 1000L
    private const val STALE_MS = 24 * 60 * 60 * 1000L

    fun of(position: FriendPosition, nowMs: Long): WidgetPresence {
      val contactAge = nowMs - position.sealedMs.toLong()
      if (contactAge > STALE_MS) return OUT_OF_CONTACT
      return when (position.state?.toInt()) {
        FIX_STATE_PARKED -> PARKED
        FIX_STATE_NO_FIX -> if (contactAge > MOVING_SILENCE_MS) OUT_OF_CONTACT else NO_SIGNAL
        else -> {
          val positionAge = nowMs - position.ts.toLong()
          when {
            contactAge <= LIVE_WINDOW_MS && positionAge <= LIVE_WINDOW_MS -> LIVE
            contactAge <= MOVING_SILENCE_MS -> RECENT
            else -> OUT_OF_CONTACT
          }
        }
      }
    }
  }
}

/**
 * Draws one widget as one bitmap. Everything is laid out in dp on a canvas scaled by [scale], so
 * a map drawn by the core at the same scale lands pixel for pixel.
 *
 * Nothing here keeps anything: a bitmap goes into a `RemoteViews` and is dropped.
 */
internal class WidgetPainter(
  private val context: Context,
  val widthDp: Float,
  val heightDp: Float,
  val scale: Float,
) {
  val widthPx = (widthDp * scale).roundToInt().coerceAtLeast(16)
  val heightPx = (heightDp * scale).roundToInt().coerceAtLeast(16)
  private val bitmap: Bitmap = Bitmap.createBitmap(widthPx, heightPx, Bitmap.Config.ARGB_8888)
  private val canvas = Canvas(bitmap).apply { scale(scale, scale) }
  private val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
  private val stroke = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }

  init {
    // Before Android 12 nothing clips a widget to its corners for us.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
      canvas.clipPath(
        Path().apply {
          addRoundRect(RectF(0f, 0f, widthDp, heightDp), RADIUS, RADIUS, Path.Direction.CW)
        }
      )
    }
  }

  fun finish(): Bitmap = bitmap

  // ---- type ----

  private fun display(sizeDp: Float, color: Int): TextPaint =
    TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
      typeface = DISPLAY
      textSize = sizeDp
      this.color = color
      letterSpacing = 0.01f
    }

  private fun body(sizeDp: Float, color: Int, bold: Boolean = false): TextPaint =
    TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
      typeface = if (bold) BODY_BOLD else BODY
      textSize = sizeDp
      this.color = color
    }

  private fun fit(text: String, paint: TextPaint, widthDp: Float): String =
    TextUtils.ellipsize(text, paint, widthDp.coerceAtLeast(0f), TextUtils.TruncateAt.END).toString()

  /** Text with its baseline at [y], starting at [x]. */
  private fun text(value: String, x: Float, y: Float, paint: TextPaint, maxWidth: Float) {
    canvas.drawText(fit(value, paint, maxWidth), x, y, paint)
  }

  private fun textCentered(value: String, cx: Float, y: Float, paint: TextPaint, maxWidth: Float) {
    val fitted = fit(value, paint, maxWidth)
    canvas.drawText(fitted, cx - paint.measureText(fitted) / 2f, y, paint)
  }

  // ---- pieces ----

  fun background(color: Int) {
    canvas.drawColor(color)
  }

  /** The core's picture, top-left at ([x], [y]) in dp. */
  fun map(map: WidgetMap, x: Float, y: Float) {
    val w = map.width.toInt()
    val h = map.height.toInt()
    if (w <= 0 || h <= 0 || map.rgba.size < w * h * 4) return
    val picture = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
    picture.copyPixelsFromBuffer(ByteBuffer.wrap(map.rgba, 0, w * h * 4))
    canvas.save()
    canvas.scale(1f / scale, 1f / scale)
    canvas.drawBitmap(picture, x * scale, y * scale, null)
    canvas.restore()
    picture.recycle()
  }

  /** Where we are: a ring and a filled dot. */
  fun you(xDp: Float, yDp: Float) {
    fill.color = withAlpha(FERN, 0.24f)
    canvas.drawCircle(xDp, yDp, 12f, fill)
    stroke.color = INK
    stroke.strokeWidth = 4f
    canvas.drawCircle(xDp, yDp, 12f, stroke)
    stroke.color = FERN
    stroke.strokeWidth = 2f
    canvas.drawCircle(xDp, yDp, 12f, stroke)
    fill.color = INK
    canvas.drawCircle(xDp, yDp, 6.5f, fill)
    fill.color = FERN
    canvas.drawCircle(xDp, yDp, 5f, fill)
  }

  /**
   * A friend on a map: ring, dot and the card with their cryptid above it. [bounds] is the map's
   * rectangle; a card that would not fit in it is drawn smaller, or left out.
   */
  fun pin(
    xDp: Float,
    yDp: Float,
    friend: WidgetFriend?,
    bounds: RectF,
    named: Boolean = true,
    taken: MutableList<RectF> = ArrayList(),
  ) {
    val color = friendColor(friend)
    fill.color = withAlpha(color, 0.22f)
    canvas.drawCircle(xDp, yDp, 15f, fill)
    stroke.color = INK
    stroke.strokeWidth = 1.5f
    canvas.drawCircle(xDp, yDp, 15f, stroke)
    fill.color = INK
    canvas.drawCircle(xDp, yDp, 8.5f, fill)
    fill.color = color
    canvas.drawCircle(xDp, yDp, 7f, fill)

    val card = sigilCard(xDp, yDp, friend, bounds)
    if (card != null) {
      val r = 9f * card.height() / 44f
      fill.color = color
      canvas.drawRoundRect(card, r, r, fill)
      stroke.color = INK
      stroke.strokeWidth = 1.5f
      canvas.drawRoundRect(card, r, r, stroke)
      sigil(
        friend?.sigil.orEmpty(),
        RectF(card.left + 4f, card.top + 3f, card.right - 4f, card.bottom - 3f),
        NAVY,
      )
      taken.add(card)
    }
    val name = friend?.name.orEmpty()
    if (named && name.isNotBlank()) nameTag(xDp, yDp, name, color, bounds, card, taken)
  }

  /** Where a pin's card goes: over the dot, under it when there is no room, or nowhere. */
  private fun sigilCard(xDp: Float, yDp: Float, friend: WidgetFriend?, bounds: RectF): RectF? {
    if (friend?.sigil.isNullOrBlank()) return null
    val room = min(bounds.height(), bounds.width())
    val size = when {
      room >= 150f -> 1f
      room >= 96f -> 0.78f
      else -> return null
    }
    val cardW = 64f * size
    val cardH = 44f * size
    val left =
      (xDp - cardW / 2f)
        .coerceIn(bounds.left + 4f, (bounds.right - 4f - cardW).coerceAtLeast(bounds.left + 4f))
    var top = yDp - 15f - 5f - cardH
    // No room above the dot: the card goes under it.
    if (top < bounds.top + 4f) top = yDp + 15f + 5f
    if (top + cardH > bounds.bottom - 4f) return null
    return RectF(left, top, left + cardW, top + cardH)
  }

  /**
   * Who a pin is: their name on a tag in their colour, under the dot where there is room and
   * beside it where there is not. It stays inside [bounds] and off everything in [taken] (the
   * place label, cards, the tags drawn before it) when any of its places allows.
   */
  private fun nameTag(
    xDp: Float,
    yDp: Float,
    name: String,
    color: Int,
    bounds: RectF,
    card: RectF?,
    taken: MutableList<RectF>,
  ) {
    val paint = body(10.5f, NAVY, bold = true)
    val label = fit(name, paint, min(96f, bounds.width() - 20f))
    val w = paint.measureText(label) + 12f
    val h = 16f
    fun at(left: Float, top: Float): RectF {
      val l = left.coerceIn(bounds.left + 3f, (bounds.right - 3f - w).coerceAtLeast(bounds.left + 3f))
      return RectF(l, top, l + w, top + h)
    }
    val under = if (card != null && card.top > yDp) card.bottom + 3f else yDp + 15f + 3f
    val over = if (card != null && card.top < yDp) card.top - 3f - h else yDp - 15f - 3f - h
    val places =
      listOf(
        at(xDp - w / 2f, under),
        at(xDp + 15f + 4f, yDp - h / 2f),
        at(xDp - 15f - 4f - w, yDp - h / 2f),
        at(xDp - w / 2f, over),
      )
    fun fits(r: RectF) = r.top >= bounds.top + 3f && r.bottom <= bounds.bottom - 3f
    fun free(r: RectF) = taken.none { RectF.intersects(it, r) }
    val tag = places.firstOrNull { fits(it) && free(it) } ?: places.firstOrNull { fits(it) } ?: return
    fill.color = color
    canvas.drawRoundRect(tag, 8f, 8f, fill)
    stroke.color = INK
    stroke.strokeWidth = 1f
    canvas.drawRoundRect(tag, 8f, 8f, stroke)
    canvas.drawText(label, tag.left + 6f, tag.top + 11.8f, paint)
    taken.add(tag)
  }

  /** The cryptid's lines, monospace, as large as fits [box]. */
  fun sigil(art: String, box: RectF, color: Int) {
    val lines = art.lines().dropWhile { it.isBlank() }.dropLastWhile { it.isBlank() }
    if (lines.isEmpty()) return
    val paint =
      TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
        typeface = MONO
        this.color = color
        textSize = 100f
      }
    val widest = lines.maxOf { paint.measureText(it.trimEnd()) }.coerceAtLeast(1f)
    val lineHeight = 1.08f
    val size =
      min(box.width() / (widest / 100f), box.height() / (lines.size * lineHeight)).coerceAtMost(40f)
    paint.textSize = size
    val blockH = lines.size * size * lineHeight
    val blockW = widest / 100f * size
    val x = box.centerX() - blockW / 2f
    var y = box.centerY() - blockH / 2f - paint.fontMetrics.ascent * 0.92f
    for (line in lines) {
      canvas.drawText(line.trimEnd(), x, y, paint)
      y += size * lineHeight
    }
  }

  /** The shape that is the status, centred at ([cx], [cy]) inside radius [r]. */
  fun statusShape(presence: WidgetPresence, cx: Float, cy: Float, r: Float, color: Int) {
    fill.color = color
    when (presence) {
      WidgetPresence.LIVE,
      WidgetPresence.RECENT -> canvas.drawPath(wobble(cx, cy, r, 8, 0.085f), fill)
      WidgetPresence.PARKED,
      WidgetPresence.UNKNOWN -> canvas.drawPath(wobble(cx, cy, r, 12, 0.04f), fill)
      WidgetPresence.NO_SIGNAL -> pixelCircle(cx, cy, r)
      WidgetPresence.OUT_OF_CONTACT -> canvas.drawPath(ghost(cx, cy, r), fill)
    }
  }

  private fun wobble(cx: Float, cy: Float, r: Float, bumps: Int, depth: Float): Path {
    val path = Path()
    val steps = 240
    for (i in 0..steps) {
      val t = 2.0 * PI * i / steps
      val rr = r * (1f + depth * cos(bumps * t).toFloat()) / (1f + depth)
      val x = cx + rr * cos(t).toFloat()
      val y = cy + rr * sin(t).toFloat()
      if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
    }
    path.close()
    return path
  }

  private fun pixelCircle(cx: Float, cy: Float, r: Float) {
    val cells = 9
    val cell = 2f * r / cells
    for (row in 0 until cells) {
      for (col in 0 until cells) {
        val x = (col + 0.5f - cells / 2f) * cell
        val y = (row + 0.5f - cells / 2f) * cell
        if (x * x + y * y <= (r * 0.97f) * (r * 0.97f)) {
          canvas.drawRect(
            cx + x - cell / 2f - 0.2f,
            cy + y - cell / 2f - 0.2f,
            cx + x + cell / 2f + 0.2f,
            cy + y + cell / 2f + 0.2f,
            fill,
          )
        }
      }
    }
  }

  private fun ghost(cx: Float, cy: Float, r: Float): Path {
    val w = r * 0.88f
    val path = Path()
    val bottom = cy + r * 0.86f
    path.moveTo(cx - w, bottom)
    path.lineTo(cx - w, cy - r + w)
    path.arcTo(RectF(cx - w, cy - r, cx + w, cy - r + 2f * w), 180f, 180f)
    path.lineTo(cx + w, bottom)
    // Three scallops along the hem.
    val waves = 3
    val step = 2f * w / waves
    for (i in 0 until waves) {
      val x0 = cx + w - i * step
      path.quadTo(x0 - step / 4f, bottom + r * 0.2f, x0 - step / 2f, bottom)
      path.quadTo(x0 - 3f * step / 4f, bottom - r * 0.2f, x0 - step, bottom)
    }
    path.close()
    return path
  }

  // ---- whole widgets ----

  /** [clear]: no panel behind it, for the widgets that sit on the wallpaper. */
  fun message(palette: WidgetPalette, title: String, clear: Boolean = false) {
    if (!clear) background(palette.surface)
    fill.color = palette.primaryContainer
    val r = min(widthDp, heightDp) * 0.2f
    canvas.drawPath(wobble(widthDp / 2f, heightDp / 2f - 12f, r, 8, 0.085f), fill)
    val paint = display(min(16f, widthDp / 9f), palette.onSurface)
    if (clear) onWallpaper(paint)
    textCentered(title, widthDp / 2f, heightDp / 2f + r + 12f, paint, widthDp - 24f)
  }

  /** White with a dark halo: readable on a wallpaper of any colour. */
  private fun onWallpaper(paint: TextPaint): TextPaint =
    paint.apply {
      color = Color.WHITE
      setShadowLayer(3.5f, 0f, 0.8f, 0xE6000000.toInt())
    }

  private fun wallpaperText(value: String, cx: Float, y: Float, paint: TextPaint, maxWidth: Float) {
    // Twice: one pass of a blurred shadow is too faint under thin strokes on a pale wallpaper.
    textCentered(value, cx, y, paint, maxWidth)
    textCentered(value, cx, y, paint, maxWidth)
  }

  fun ground(palette: WidgetPalette, map: WidgetMap?, place: String?, friends: Map<String, WidgetFriend>) {
    background(palette.surface)
    val panel = groundPanelDp(heightDp)
    val mapH = heightDp - panel
    if (map != null) {
      map(map, 0f, 0f)
      val bounds = RectF(0f, 0f, widthDp, mapH)
      val taken = ArrayList<RectF>()
      // Dots first, so no tag is laid where another friend's dot is about to be.
      for (pin in map.pins) taken.add(dotRect(pin.x / scale, pin.y / scale))
      for (pin in map.pins) {
        pin(pin.x / scale, pin.y / scale, friends[pin.endpoint], bounds, taken = taken)
      }
      map.you?.takeIf { it.size >= 2 }?.let { you(it[0] / scale, it[1] / scale) }
    }
    val pad = 14f
    val pct = map?.exploredPct?.toInt() ?: 0
    val pctPaint = display(15f, palette.onSurface)
    val pctText = "$pct%"
    val pctW = pctPaint.measureText(pctText)
    val titleY = mapH + 24f
    canvas.drawText(pctText, widthDp - pad - pctW, titleY, pctPaint)
    text(
      place ?: "Here",
      pad,
      titleY,
      display(15f, palette.onSurface),
      widthDp - 2f * pad - pctW - 8f,
    )
    // Sixteen segments, filled in proportion.
    val segments = 16
    val gap = 2.5f
    val barTop = titleY + 10f
    val barH = 6f
    val segW = (widthDp - 2f * pad - gap * (segments - 1)) / segments
    val lit = if (pct <= 0) 0 else ((pct * segments + 99) / 100).coerceIn(1, segments)
    for (i in 0 until segments) {
      fill.color = if (i < lit) FERN_DEEP.takeUnless { palette.dark } ?: FERN else withAlpha(palette.onSurface, 0.14f)
      val x = pad + i * (segW + gap)
      canvas.drawRoundRect(RectF(x, barTop, x + segW, barTop + barH), 2f, 2f, fill)
    }
  }

  /**
   * Friends side by side, each a status shape with their cryptid in it. [clear] draws no panel:
   * the shapes sit on the wallpaper and the words are white with a halo.
   */
  fun friends(
    palette: WidgetPalette,
    friends: List<WidgetPerson>,
    nowMs: Long,
    clear: Boolean = false,
    most: Int = 3,
  ) {
    if (!clear) background(palette.surface)
    val shown = friends.take(if (widthDp < 220f) min(most, 2) else most)
    if (shown.isEmpty()) return
    val pad = if (clear) 2f else 10f
    val colW = min((widthDp - 2f * pad) / shown.size, if (shown.size == 1) 220f else 150f)
    val startX = (widthDp - colW * shown.size) / 2f
    val textH = if (clear) 42f else 38f
    val r = min((colW - (if (clear) 8f else 14f)) / 2f, (heightDp - 2f * pad - textH) / 2f).coerceAtLeast(12f)
    val blockH = 2f * r + textH
    val top = (heightDp - blockH) / 2f
    shown.forEachIndexed { i, friend ->
      val cx = startX + colW * (i + 0.5f)
      val cy = top + r
      val presence = friend.position?.let { WidgetPresence.of(it, nowMs) }
      // Nothing heard yet: the plain shape, and the words under it say so.
      statusShape(presence ?: WidgetPresence.UNKNOWN, cx, cy, r, colorOf(friend.color))
      val inner = r * 0.6f
      sigil(friend.sigil, RectF(cx - inner, cy - inner * 0.8f, cx + inner, cy + inner * 0.8f), NAVY)
      val name = display(13.5f, palette.onSurface)
      val place = body(11.5f, palette.secondary, bold = clear)
      val nameText = friend.name.ifBlank { "Friend" }
      val placeText = if (presence == null) WAITING else friend.place ?: presence.label
      if (clear) {
        // A faint dark plate under the words: nothing on a dark wallpaper, and what keeps white
        // readable on a pale one, where a halo alone is not enough.
        onWallpaper(name)
        onWallpaper(place)
        val wide =
          maxOf(name.measureText(fit(nameText, name, colW - 6f)), place.measureText(fit(placeText, place, colW - 6f)))
        fill.color = withAlpha(Color.BLACK, 0.42f)
        canvas.drawRoundRect(
          RectF(cx - wide / 2f - 8f, cy + r + 4f, cx + wide / 2f + 8f, cy + r + 39f),
          10f,
          10f,
          fill,
        )
        wallpaperText(nameText, cx, cy + r + 18f, name, colW - 6f)
        wallpaperText(placeText, cx, cy + r + 33f, place, colW - 6f)
      } else {
        textCentered(nameText, cx, cy + r + 17f, name, colW - 6f)
        textCentered(placeText, cx, cy + r + 32f, place, colW - 6f)
      }
    }
  }

  fun friendMap(palette: WidgetPalette, map: WidgetMap?, friend: WidgetFriend?, friends: Map<String, WidgetFriend>) {
    background(palette.surface)
    val panel = FRIEND_PANEL_DP
    val mapH = heightDp - panel
    if (map != null) {
      map(map, 0f, 0f)
      val bounds = RectF(0f, 0f, widthDp, mapH)
      map.you?.takeIf { it.size >= 2 }?.let { you(it[0] / scale, it[1] / scale) }
      // The panel under the map already says who this is.
      for (pin in map.pins) {
        pin(pin.x / scale, pin.y / scale, friends[pin.endpoint], bounds, named = false)
      }
    }
    val pad = 14f
    // Their colour is made for a dark ground: on a light panel it is a dot beside a dark name.
    val nameX = if (palette.dark) pad else pad + 17f
    if (!palette.dark) {
      fill.color = INK
      canvas.drawCircle(pad + 6f, mapH + 17.5f, 6f, fill)
      fill.color = friendColor(friend)
      canvas.drawCircle(pad + 6f, mapH + 17.5f, 4.8f, fill)
    }
    text(
      friend?.name?.ifBlank { "Friend" } ?: "Friend",
      nameX,
      mapH + 23f,
      display(15.5f, if (palette.dark) friendColor(friend) else palette.onSurface),
      widthDp - pad - nameX,
    )
    text(
      friend?.place ?: map?.place ?: "",
      pad,
      mapH + 40f,
      body(12f, palette.secondary),
      widthDp - 2f * pad,
    )
  }

  /**
   * One stop of the friends map. The map fills the widget; on a tall one,
   * who is at the stop is a card over its foot, as tall as the stop has friends. The core was
   * asked to keep that much of the picture clear of markers ([stopListClearDp]).
   */
  fun stop(palette: WidgetPalette, map: WidgetMap, friends: Map<String, WidgetFriend>) {
    background(palette.surface)
    map(map, 0f, 0f)
    val here = map.pins.mapNotNull { friends[it.endpoint] }
    val rows = if (stopHasList(heightDp)) min(here.size, STOP_LIST_ROWS) else 0
    val cardH = if (rows > 0) 2f * STOP_CARD_PAD + rows * STOP_ROW_DP else 0f
    val mapH = if (rows > 0) heightDp - STOP_CARD_MARGIN - cardH - 4f else heightDp
    val bounds = RectF(0f, 0f, widthDp, mapH)
    map.you?.takeIf { it.size >= 2 }?.let { you(it[0] / scale, it[1] / scale) }

    val chipPaint = body(12f, NAVY, bold = true)
    val label = fit(map.place ?: "Somewhere", chipPaint, widthDp - 2f * 10f - 22f)
    val chipW = chipPaint.measureText(label) + 22f
    val chip = RectF(10f, 10f, 10f + chipW, 10f + 26f)

    // The place label's corner is its own: cards and name tags keep off it.
    val taken = arrayListOf(RectF(chip.left - 3f, chip.top - 3f, chip.right + 3f, chip.bottom + 3f))
    for (pin in map.pins) taken.add(dotRect(pin.x / scale, pin.y / scale))
    val pinBounds = RectF(0f, 38f, widthDp, mapH)
    for (pin in map.pins) {
      val y = pin.y / scale
      pin(
        pin.x / scale,
        y,
        friends[pin.endpoint],
        if (y > 38f + 70f) pinBounds else bounds,
        taken = taken,
      )
    }

    fill.color = Color.WHITE
    canvas.drawRoundRect(chip, 13f, 13f, fill)
    canvas.drawText(label, chip.left + 11f, chip.top + 17.5f, chipPaint)

    if (rows == 0) return
    val card =
      RectF(
        STOP_CARD_MARGIN,
        heightDp - STOP_CARD_MARGIN - cardH,
        widthDp - STOP_CARD_MARGIN,
        heightDp - STOP_CARD_MARGIN,
      )
    fill.color = palette.surface
    canvas.drawRoundRect(card, 18f, 18f, fill)
    here.take(rows).forEachIndexed { i, friend ->
      val mid = card.top + STOP_CARD_PAD + (i + 0.5f) * STOP_ROW_DP
      fill.color = friendColor(friend)
      canvas.drawCircle(card.left + 16f, mid, 5f, fill)
      val name = display(13.5f, palette.onSurface)
      val fitted = fit(friend.name.ifBlank { "Friend" }, name, card.width() * 0.5f)
      canvas.drawText(fitted, card.left + 30f, mid + 5f, name)
      val place = body(12f, palette.secondary)
      val placeText =
        fit(friend.place ?: map.place ?: "", place, card.width() - 30f - name.measureText(fitted) - 26f)
      canvas.drawText(placeText, card.right - 14f - place.measureText(placeText), mid + 4.5f, place)
    }
  }

  private fun dotRect(xDp: Float, yDp: Float) = RectF(xDp - 16f, yDp - 16f, xDp + 16f, yDp + 16f)

  private fun friendColor(friend: WidgetFriend?): Int = colorOf(friend?.color)

  private fun colorOf(hex: String?): Int =
    hex?.let { runCatching { Color.parseColor(it) }.getOrNull() } ?: FALLBACK_FRIEND

  companion object {
    const val RADIUS = 28f
    /** The place of a chosen friend nothing has been heard from. */
    const val WAITING = "Waiting for location"
    const val FRIEND_PANEL_DP = 52f
    private val FERN = 0xFF4CFFAB.toInt()
    /** Fern on a light surface: the same hue, dark enough to read against lavender. */
    private val FERN_DEEP = 0xFF12B877.toInt()
    private val INK = 0xFF0B1220.toInt()
    private val NAVY = 0xFF07131F.toInt()
    private val FALLBACK_FRIEND = 0xFFDDD0FF.toInt()

    private val DISPLAY: Typeface =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        Typeface.create(Typeface.create("sans-serif", Typeface.NORMAL), 800, false)
      } else {
        Typeface.create("sans-serif", Typeface.BOLD)
      }
    private val BODY: Typeface = Typeface.create("sans-serif", Typeface.NORMAL)
    private val BODY_BOLD: Typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
    private val MONO: Typeface = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD)

    /** The ground widget's text panel under its map. */
    fun groundPanelDp(heightDp: Float): Float = 52f

    // The friends map's list card: only on a tall widget, one row per friend at the stop.
    const val STOP_LIST_ROWS = 3
    const val STOP_ROW_DP = 28f
    private const val STOP_CARD_MARGIN = 10f
    private const val STOP_CARD_PAD = 6f
    /** What the core keeps clear of markers under a list of no rows: the card's frame and air. */
    const val STOP_LIST_BASE_DP = STOP_CARD_MARGIN + 2f * STOP_CARD_PAD + 8f

    fun stopHasList(heightDp: Float): Boolean = heightDp >= 250f

    fun withAlpha(color: Int, alpha: Float): Int =
      Color.argb((alpha * 255).roundToInt(), Color.red(color), Color.green(color), Color.blue(color))
  }
}

/** A pin's friend, by endpoint. */
internal fun List<WidgetFriend>.byEndpoint(): Map<String, WidgetFriend> = associateBy { it.endpoint }
