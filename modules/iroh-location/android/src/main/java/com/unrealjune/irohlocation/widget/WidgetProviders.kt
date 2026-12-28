package com.unrealjune.irohlocation.widget

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.os.Bundle

/**
 * What the four providers share: every event the launcher sends is a reason to draw again, and
 * the drawing is [WidgetRefresher]'s. The clock is the launcher's `updatePeriodMillis` and the
 * app's own news (a roster change, a pull that brought something); the one alarm is the friends
 * map's change of stop, which never wakes the phone.
 */
internal abstract class ScWidgetProvider : AppWidgetProvider() {
  private var reason: String? = null

  override fun onReceive(context: Context, intent: Intent) {
    reason = null
    // The callbacks below only note why; one refresh follows, kept alive past this broadcast.
    super.onReceive(context, intent)
    // The friends map's own clock: the next stop's turn (`WidgetRefresher.turnStops`).
    if (intent.action == ACTION_TURN) reason = WidgetRefresher.CYCLE
    val why = reason ?: return
    WidgetRefresher.refreshFrom(goAsync(), context, why)
  }

  override fun onUpdate(context: Context, manager: AppWidgetManager, appWidgetIds: IntArray) {
    reason = "update"
  }

  override fun onAppWidgetOptionsChanged(
    context: Context,
    manager: AppWidgetManager,
    appWidgetId: Int,
    newOptions: Bundle,
  ) {
    reason = "resized"
  }

  override fun onEnabled(context: Context) {
    reason = "enabled"
  }

  companion object {
    const val ACTION_TURN = "com.unrealjune.irohlocation.widget.TURN"
  }

  override fun onDeleted(context: Context, appWidgetIds: IntArray) {
    for (id in appWidgetIds) WidgetRefresher.forget(context, id)
  }
}

/** Where we are, fogged, and how much of it we have walked. */
internal class GroundWidget : ScWidgetProvider()

/** Up to three friends, the latest or the ones chosen; each one's shape is their status. */
internal class FriendsWidget : ScWidgetProvider()

/** One friend on a map, light or dark with the system. */
internal class FriendMapWidget : ScWidgetProvider()

/** Every stop friends are at, one at a time, five minutes each. */
internal class FriendsMapWidget : ScWidgetProvider()

/** The friends widget with no panel: the shapes sit on the wallpaper. */
internal class FriendsClearWidget : ScWidgetProvider()

/** One chosen friend as a large shape on the wallpaper. */
internal class FriendClearWidget : ScWidgetProvider()
