package com.unrealjune.irohlocation.widget

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.os.Bundle

/**
 * What the four providers share: every event the launcher sends is a reason to draw again, and
 * the drawing is [WidgetRefresher]'s. No timer or alarm of our own: the launcher's
 * `updatePeriodMillis` and the app's own news (a roster change, a pull that brought something)
 * are the clock.
 */
internal abstract class ScWidgetProvider : AppWidgetProvider() {
  private var reason: String? = null

  override fun onReceive(context: Context, intent: Intent) {
    reason = null
    // The callbacks below only note why; one refresh follows, kept alive past this broadcast.
    super.onReceive(context, intent)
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

  override fun onDeleted(context: Context, appWidgetIds: IntArray) {
    for (id in appWidgetIds) WidgetRefresher.chooseFriend(context, id, null)
  }
}

/** Where we are, fogged, and how much of it we have walked. */
internal class GroundWidget : ScWidgetProvider()

/** Up to three friends; each one's shape is their status. */
internal class FriendsWidget : ScWidgetProvider()

/** One friend on a dark map. */
internal class FriendMapWidget : ScWidgetProvider()

/** Every stop friends are at, one picture after another. */
internal class FriendsMapWidget : ScWidgetProvider()

/** The friends widget with no panel: the shapes sit on the wallpaper. */
internal class FriendsClearWidget : ScWidgetProvider()

/** One chosen friend as a large shape on the wallpaper. */
internal class FriendClearWidget : ScWidgetProvider()
