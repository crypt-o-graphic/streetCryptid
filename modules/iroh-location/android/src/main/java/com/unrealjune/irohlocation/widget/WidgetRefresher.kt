package com.unrealjune.irohlocation.widget

import android.app.AlarmManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.ComponentCallbacks
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Bundle
import android.os.Debug
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.widget.RemoteViews
import com.unrealjune.irohlocation.IrohAndroidBootstrap
import com.unrealjune.irohlocation.KeystoreDeviceSecrets
import com.unrealjune.irohlocation.NodeStorage
import com.unrealjune.irohlocation.R
import java.io.File
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import uniffi.iroh_location.WidgetAsk
import uniffi.iroh_location.WidgetFriend
import uniffi.iroh_location.WidgetMap
import uniffi.iroh_location.WidgetScene
import uniffi.iroh_location.widgetScene

/**
 * The widgets. Each draws from the same scene (`widget_scene.rs`). A [clear] one has no panel
 * behind it: it sits on the wallpaper.
 */
internal enum class WidgetKind(
  val provider: Class<*>,
  val defaultWidthDp: Float,
  val defaultHeightDp: Float,
  val clear: Boolean = false,
) {
  GROUND(GroundWidget::class.java, 170f, 180f),
  FRIENDS(FriendsWidget::class.java, 350f, 180f),
  FRIEND_MAP(FriendMapWidget::class.java, 170f, 180f),
  FRIENDS_MAP(FriendsMapWidget::class.java, 350f, 180f),
  FRIENDS_CLEAR(FriendsClearWidget::class.java, 350f, 180f, clear = true),
  FRIEND_CLEAR(FriendClearWidget::class.java, 170f, 180f, clear = true),
}

/**
 * Draws every widget on the home screen, from one call into the core.
 *
 * A widget runs in the app's process, so there is nothing to share and no second copy of
 * anything: the core receives (`widget_receive.rs`) and draws the maps, and this puts markers and
 * words over them and hands the bitmaps to the launcher.
 *
 * It keeps NOTHING. No position is written to a file, a preference or the log, no bitmap is
 * cached, and no region is watched for anyone. Between refreshes the only thing that exists is
 * what the core itself keeps (the sessions, and the tile cache it prunes). The one thing stored
 * here is which friends a widget was pointed at: endpoint ids, which are not places.
 */
internal object WidgetRefresher {
  private const val TAG = "sc-widget"
  private const val DEBOUNCE_MS = 2_000L
  private const val FIRST_DELAY_MS = 250L
  private const val PULL_BUDGET_MS = 8_000L
  private const val PULL_EVERY_MS = 60_000L
  /** A whole refresh, tiles included. A run past this is abandoned and the next one starts over. */
  private const val RUN_LIMIT_MS = 40_000L
  private const val PREFS = "sc_widget"

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
  private val running = Mutex()
  private val lock = Any()
  private var queued: Job? = null
  @Volatile private var lastFinishedAt = 0L
  @Volatile private var lastPullAt = -PULL_EVERY_MS

  fun dataFile(context: Context): File = File(context.applicationContext.filesDir, "widget-roster.json")

  private fun tileDir(context: Context): File = File(context.applicationContext.cacheDir, "widget-tiles")

  /**
   * Ask for a redraw. Calls close together become one; the job returned ends when that one has
   * drawn. Never blocks.
   */
  fun refresh(context: Context, reason: String): Job {
    val app = context.applicationContext
    watchTheme(app)
    synchronized(lock) {
      queued?.let { return it }
      val job =
        scope.launch {
          val since = SystemClock.elapsedRealtime() - lastFinishedAt
          delay(if (lastFinishedAt == 0L) FIRST_DELAY_MS else (DEBOUNCE_MS - since).coerceIn(FIRST_DELAY_MS, DEBOUNCE_MS))
          synchronized(lock) { queued = null }
          running.withLock {
            try {
              withTimeoutOrNull(RUN_LIMIT_MS) { run(app, reason) }
                ?: Log.w(TAG, "refresh outcome=timeout reason=$reason")
            } catch (e: Exception) {
              Log.w(TAG, "refresh outcome=failed reason=$reason error=${e.javaClass.simpleName}")
            } finally {
              lastFinishedAt = SystemClock.elapsedRealtime()
            }
          }
        }
      queued = job
      return job
    }
  }

  /** From a broadcast receiver: keep it alive for the redraw, for at most [limitMs]. */
  fun refreshFrom(pending: android.content.BroadcastReceiver.PendingResult?, context: Context, reason: String, limitMs: Long = 9_000L) {
    val job = refresh(context, reason)
    if (pending == null) return
    scope.launch {
      withTimeoutOrNull(limitMs) { job.join() }
      runCatching { pending.finish() }
    }
  }

  @Volatile private var themeWatched = false
  @Volatile private var drawnNight: Boolean? = null

  /**
   * A widget is a picture, so the launcher cannot restyle it: when the system goes dark or light
   * it has to be drawn again. Nothing is broadcast to a manifest receiver for that, so a process
   * that has drawn widgets listens for its own configuration changing. No polling; a process
   * that is not running hears nothing, and its widgets follow at the launcher's next update.
   */
  private fun watchTheme(app: Context) {
    if (themeWatched) return
    synchronized(lock) {
      if (themeWatched) return
      themeWatched = true
    }
    app.registerComponentCallbacks(
      object : ComponentCallbacks {
        override fun onConfigurationChanged(newConfig: Configuration) {
          val night =
            (newConfig.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
          // Rotations and locale changes come through here too: only the theme is news.
          if (drawnNight != null && drawnNight != night) refresh(app, "theme")
        }

        override fun onLowMemory() {}
      },
    )
  }

  /** Which friend a one-friend widget shows; `null` is whoever was heard from last. */
  fun chosenFriend(context: Context, appWidgetId: Int): String? =
    context.applicationContext
      .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .getString("friend_$appWidgetId", null)

  fun chooseFriend(context: Context, appWidgetId: Int, endpoint: String?) {
    context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().apply {
      if (endpoint == null) remove("friend_$appWidgetId") else putString("friend_$appWidgetId", endpoint)
    }.apply()
  }

  /** Whom a friends widget shows, in order; empty is the latest three. Endpoint ids only. */
  fun chosenFriends(context: Context, appWidgetId: Int): List<String> =
    context.applicationContext
      .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .getString("friends_$appWidgetId", null)
      ?.split(',')
      ?.filter { it.isNotBlank() }
      .orEmpty()

  fun chooseFriends(context: Context, appWidgetId: Int, endpoints: List<String>) {
    context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().apply {
      if (endpoints.isEmpty()) remove("friends_$appWidgetId")
      else putString("friends_$appWidgetId", endpoints.take(MOST_CHOSEN).joinToString(","))
    }.apply()
  }

  /** A removed widget leaves nothing behind. */
  fun forget(context: Context, appWidgetId: Int) {
    context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
      .remove("friend_$appWidgetId")
      .remove("friends_$appWidgetId")
      .apply()
  }

  /** Name, sigil and colour of everyone in the file the app writes: no positions are in it. */
  fun roster(context: Context): Map<String, WidgetPerson> {
    val people = LinkedHashMap<String, WidgetPerson>()
    runCatching {
      val friends = JSONObject(dataFile(context).readText()).optJSONObject("friends")
      friends?.keys()?.forEach { endpoint ->
        val friend = friends.optJSONObject(endpoint) ?: return@forEach
        people[endpoint] =
          WidgetPerson(
            endpoint,
            friend.optString("name"),
            friend.optString("sigil"),
            friend.optString("color"),
            null,
            null,
          )
      }
    }
    return people
  }

  /**
   * Whom a friends widget shows. Chosen friends, in their order, each drawn whether or not a
   * position is held for them; one no longer in the roster is dropped, and with none left (or
   * none chosen) it is the latest three.
   */
  private fun people(
    app: Context,
    id: Int,
    friends: List<WidgetFriend>,
    byEndpoint: Map<String, WidgetFriend>,
    roster: Lazy<Map<String, WidgetPerson>>,
  ): List<WidgetPerson> {
    val chosen = chosenFriends(app, id)
    if (chosen.isNotEmpty()) {
      val kept = chosen.mapNotNull { byEndpoint[it]?.person() ?: roster.value[it] }
      if (kept.isNotEmpty()) return kept
    }
    return friends.map { it.person() }
  }

  private class Instance(
    val kind: WidgetKind,
    val id: Int,
    val widthDp: Float,
    val heightDp: Float,
    var scale: Float,
    var ask: Int = -1,
  )

  private fun sizeOf(options: Bundle?, kind: WidgetKind): Pair<Float, Float> {
    // Portrait is the narrow width and the tall height; the launcher reports both orientations.
    val w = options?.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 0) ?: 0
    val h = options?.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 0) ?: 0
    return Pair(
      if (w > 0) w.toFloat() else kind.defaultWidthDp,
      if (h > 0) h.toFloat() else kind.defaultHeightDp,
    )
  }

  private suspend fun run(app: Context, reason: String) {
    val startedAt = SystemClock.elapsedRealtime()
    val heapStart = Debug.getNativeHeapAllocatedSize()
    val manager = AppWidgetManager.getInstance(app) ?: return
    val metrics = app.resources.displayMetrics
    val scale = min(metrics.density, 2f)
    val instances =
      WidgetKind.values().flatMap { kind ->
        manager.getAppWidgetIds(ComponentName(app, kind.provider)).map { id ->
          val (w, h) = sizeOf(manager.getAppWidgetOptions(id), kind)
          Instance(kind, id, w, h, scale)
        }
      }
    if (instances.isEmpty()) return

    // RemoteViews refuses bitmaps past about 1.5 screens of pixels, so a very large widget is
    // drawn smaller.
    val screenBytes = metrics.widthPixels.toLong() * metrics.heightPixels * 4L
    val budget = (screenBytes * 1.5 * 0.7).toLong()
    for (instance in instances) {
      val bytes = (instance.widthDp * scale * instance.heightDp * scale * 4f).toLong()
      if (bytes > budget) instance.scale = scale * sqrt(budget.toFloat() / bytes.toFloat())
    }

    // Every widget follows the system: its panel here, and the map the core is asked for.
    val night = WidgetPalette.isNight(app)
    drawnNight = night

    val seed = runCatching { KeystoreDeviceSecrets(app).identitySecret() }.getOrNull()
    if (seed == null) {
      for (instance in instances) {
        show(app, manager, instance, painter(app, instance).apply { message(WidgetPalette.of(null, night), OPEN_APP, instance.kind.clear) })
      }
      Log.i(TAG, "refresh outcome=no_identity friends=0 maps=0 widgets=${instances.size} ms=${SystemClock.elapsedRealtime() - startedAt} reason=$reason")
      return
    }

    val asks = ArrayList<WidgetAsk>()
    for (instance in instances) {
      val s = instance.scale
      val width = (instance.widthDp * s).roundToInt().coerceAtLeast(16).toUInt()
      fun height(panelDp: Float) = ((instance.heightDp - panelDp) * s).roundToInt().coerceAtLeast(16).toUInt()
      val ask =
        when (instance.kind) {
          WidgetKind.GROUND ->
            WidgetAsk("ground", null, width, height(WidgetPainter.groundPanelDp(instance.heightDp)), s, night, 1u, 0u, 0u, 0u)
          WidgetKind.FRIEND_MAP ->
            WidgetAsk("friend", chosenFriend(app, instance.id), width, height(WidgetPainter.FRIEND_PANEL_DP), s, night, 1u, 0u, 0u, 0u)
          WidgetKind.FRIENDS_MAP -> {
            // The map is the whole widget; on a tall one a card lies over its foot, and the core
            // keeps the markers out from under it.
            val list = WidgetPainter.stopHasList(instance.heightDp)
            fun px(dp: Float) = if (list) (dp * s).roundToInt().toUInt() else 0u
            WidgetAsk(
              "stops", null, width, height(0f), s, night, MAX_STOPS.toUInt(),
              px(WidgetPainter.STOP_LIST_BASE_DP),
              px(WidgetPainter.STOP_ROW_DP),
              if (list) WidgetPainter.STOP_LIST_ROWS.toUInt() else 0u,
            )
          }
          WidgetKind.FRIENDS,
          WidgetKind.FRIENDS_CLEAR,
          WidgetKind.FRIEND_CLEAR -> null
        } ?: continue
      instance.ask = asks.size
      asks.add(ask)
    }

    IrohAndroidBootstrap.install(app)
    // With a node alive in this process, ask it: it holds the session store (nothing else in
    // the process may open it) and already pulls and receives, so this dials nobody. Without
    // one, the core opens the sessions itself and this is the pull.
    val node = runCatching { NodeStorage.host.current() }.getOrNull()
    // At most one dial a minute: every placed widget asks for its own update, seconds apart.
    // Nor for a change of stop: that is the clock, not news.
    val pull =
      node == null && reason != CYCLE && SystemClock.elapsedRealtime() - lastPullAt > PULL_EVERY_MS
    if (pull) lastPullAt = SystemClock.elapsedRealtime()
    val fromNode =
      node?.let {
        runCatching {
          it.widgetScene(dataFile(app).absolutePath, tileDir(app).absolutePath, asks)
        }.getOrNull()
      }
    val scene: WidgetScene =
      fromNode
        ?: widgetScene(
          NodeStorage.stateRoot(app),
          seed,
          dataFile(app).absolutePath,
          tileDir(app).absolutePath,
          pull,
          PULL_BUDGET_MS.toULong(),
          asks,
        )
    seed.fill(0)

    // The panel and words take the app's chrome for its colour scheme, as the maps take its
    // palette (the core puts that in each map's request).
    val palette = WidgetPalette.of(scene.chrome, night)
    val friends = scene.friends
    val mapCount = scene.maps.size
    val byEndpoint = friends.byEndpoint()
    val roster = lazy { roster(app) }
    val now = System.currentTimeMillis()
    val notReady = scene.read.outcome == "not_ready"
    val mapsByAsk: Map<Int, List<WidgetMap>> = scene.maps.groupBy { it.ask.toInt() }
    var stops = 0

    // The sessions could not be read although a node is alive here: this is not "open the app",
    // and saying so would replace a picture that was right. What is on screen stays.
    val keep = notReady && node != null
    for (instance in instances) {
      val maps = mapsByAsk[instance.ask].orEmpty()
      if (keep && instance.kind != WidgetKind.GROUND) continue
      when (instance.kind) {
        WidgetKind.GROUND -> {
          val p = painter(app, instance)
          val map = maps.firstOrNull()
          if (map == null) p.message(palette, OPEN_APP) else p.ground(palette, map, scene.ownPlace, byEndpoint)
          show(app, manager, instance, p)
        }
        WidgetKind.FRIENDS -> {
          val p = painter(app, instance)
          val people = people(app, instance.id, friends, byEndpoint, roster)
          var drawn = emptyList<WidgetPerson>()
          when {
            notReady -> p.message(palette, OPEN_APP)
            people.isEmpty() -> p.message(palette, NO_FRIENDS)
            else -> drawn = p.friends(palette, people, now)
          }
          show(app, manager, instance, p, each = drawn.map { it.endpoint })
        }
        WidgetKind.FRIENDS_CLEAR -> {
          val p = painter(app, instance)
          val people = people(app, instance.id, friends, byEndpoint, roster)
          var drawn = emptyList<WidgetPerson>()
          when {
            notReady -> p.message(palette, OPEN_APP, clear = true)
            people.isEmpty() -> p.message(palette, NO_FRIENDS, clear = true)
            else -> drawn = p.friends(palette, people, now, clear = true)
          }
          show(app, manager, instance, p, each = drawn.map { it.endpoint })
        }
        WidgetKind.FRIEND_CLEAR -> {
          val p = painter(app, instance)
          val chosen = chosenFriend(app, instance.id)
          val friend = if (chosen == null) friends.firstOrNull() else byEndpoint[chosen]
          when {
            notReady -> p.message(palette, OPEN_APP, clear = true)
            friends.isEmpty() -> p.message(palette, NO_FRIENDS, clear = true)
            friend == null -> p.message(palette, NO_POSITION, clear = true)
            else -> p.friends(palette, listOf(friend.person()), now, clear = true, most = 1)
          }
          show(app, manager, instance, p, listOfNotNull((friend?.endpoint ?: chosen).takeUnless { notReady }))
        }
        WidgetKind.FRIEND_MAP -> {
          val p = painter(app, instance)
          val map = maps.firstOrNull()
          val chosen = chosenFriend(app, instance.id)
          val friend = (chosen ?: map?.pins?.firstOrNull()?.endpoint)?.let { byEndpoint[it] } ?: friends.firstOrNull().takeIf { chosen == null }
          when {
            notReady -> p.message(palette, OPEN_APP)
            friends.isEmpty() -> p.message(palette, NO_FRIENDS)
            map == null -> p.message(palette, NO_POSITION)
            else -> p.friendMap(palette, map, friend, byEndpoint)
          }
          show(app, manager, instance, p, listOfNotNull((friend?.endpoint ?: chosen).takeUnless { notReady }))
        }
        WidgetKind.FRIENDS_MAP -> {
          if (maps.isEmpty()) {
            val p = painter(app, instance)
            p.message(palette, if (notReady) OPEN_APP else NO_FRIENDS)
            show(app, manager, instance, p)
          } else {
            // One stop at a time, and the clock says which: the same one for five minutes,
            // whichever refresh draws it. (A ViewFlipper cannot keep that time: the launcher
            // restarts its interval whenever the home screen comes back, and every update puts
            // it back on its first picture.)
            stops = maxOf(stops, maps.size)
            val turn = ((now / STOP_TURN_MS) % maps.size).toInt()
            val p = painter(app, instance)
            p.stop(palette, maps[turn], byEndpoint)
            show(app, manager, instance, p, maps[turn].pins.map { it.endpoint })
          }
        }
      }
    }
    turnStops(app, stops > 1)
    // The map runtime is a JavaScript heap nothing needs until the next refresh.
    val heapBefore = Debug.getNativeHeapAllocatedSize()
    val drawn = WidgetMapPicture.end()
    fun mb(bytes: Long) = "%.1f".format(bytes / 1_048_576.0)
    // Counts and timings only: where anyone is never reaches the log.
    Log.i(
      TAG,
      "refresh outcome=${scene.read.outcome} pull=$pull friends=${friends.size} maps=$mapCount " +
        "drawn=${drawn.drawn} draw_failed=${drawn.failed} tile_kb=${drawn.tileBytes / 1024} " +
        "opened=${scene.read.opened} widgets=${instances.size} scene_ms=${scene.totalMs} " +
        "engine_ms=${drawn.engineMicros / 1000} draw_ms=${drawn.drawMicros / 1000} " +
        "each=${drawn.maps.joinToString(",")} " +
        "heap_mb=${mb(heapStart)} heap_peak_mb=${mb(drawn.heapPeak)} heap_held_mb=${mb(heapBefore)} " +
        "heap_end_mb=${mb(Debug.getNativeHeapAllocatedSize())} " +
        "ms=${SystemClock.elapsedRealtime() - startedAt} reason=$reason" +
        (scene.read.error?.let { " error=$it" } ?: ""),
    )
  }

  private fun painter(app: Context, instance: Instance) =
    WidgetPainter(app, instance.widthDp, instance.heightDp, instance.scale)

  /**
   * A tap opens the app on whoever the widget was showing (`src/app/+native-intent.tsx`): one
   * friend opens their view, several (a stop on the friends map) are put on screen together,
   * and nobody (the ground, a message) is the map at home. The link names friends and never a
   * place: the app knows where they are, and Android writes an activity start's link to the log.
   */
  private fun openApp(app: Context, instance: Instance, friends: List<String>): PendingIntent? {
    val launch = app.packageManager.getLaunchIntentForPackage(app.packageName) ?: return null
    val link =
      Uri.Builder().scheme("streetcryptid").authority("widget").apply {
        if (friends.isNotEmpty()) appendQueryParameter("friends", friends.joinToString(","))
      }.build()
    val intent =
      Intent(Intent.ACTION_VIEW, link)
        .setComponent(launch.component)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    // One pending intent per widget: two widgets showing different friends keep their own.
    return PendingIntent.getActivity(
      app,
      instance.id,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  private fun show(
    app: Context,
    manager: AppWidgetManager,
    instance: Instance,
    painter: WidgetPainter,
    friends: List<String> = emptyList(),
    each: List<String> = emptyList(),
  ) {
    val clear = instance.kind.clear
    val views =
      RemoteViews(app.packageName, if (clear) R.layout.sc_widget_clear else R.layout.sc_widget_image)
    views.setImageViewBitmap(R.id.sc_widget_picture, painter.finish())
    openApp(app, instance, friends)?.let {
      views.setOnClickPendingIntent(if (clear) R.id.sc_widget_root else android.R.id.background, it)
    }
    // Friends drawn side by side ([each], left to right) are each their own target: a tap on
    // one opens that friend, where one link naming them all would frame them together, which
    // for friends in different cities is a map of the world. The painter lays them out in
    // equal columns about the middle, so equal slices of the widget fall one on each.
    // Set every time: the launcher applies an update over the views it already has.
    views.setViewVisibility(R.id.sc_widget_taps, if (each.isEmpty()) View.GONE else View.VISIBLE)
    TAPS.forEachIndexed { i, tap ->
      val friend = each.getOrNull(i)
      views.setViewVisibility(tap, if (friend == null) View.GONE else View.VISIBLE)
      if (friend != null) openApp(app, instance, listOf(friend))?.let { views.setOnClickPendingIntent(tap, it) }
    }
    manager.updateAppWidget(instance.id, views)
  }

  /**
   * With more than one stop to show, draw again when the next one's turn starts. The alarm does
   * not wake the phone: asleep, it waits for the screen, and the refresh it then causes draws
   * whichever stop the clock has reached. With one stop or none, there is no alarm.
   */
  private fun turnStops(app: Context, wanted: Boolean) {
    val alarms = app.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
    val intent =
      Intent(app, FriendsMapWidget::class.java).setAction(ScWidgetProvider.ACTION_TURN)
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    val pending = PendingIntent.getBroadcast(app, 0, intent, flags)
    if (!wanted) return alarms.cancel(pending)
    val untilNext = STOP_TURN_MS - System.currentTimeMillis() % STOP_TURN_MS
    alarms.set(AlarmManager.ELAPSED_REALTIME, SystemClock.elapsedRealtime() + untilNext + 500L, pending)
  }

  private val TAPS = intArrayOf(R.id.sc_widget_tap_0, R.id.sc_widget_tap_1, R.id.sc_widget_tap_2)
  private const val MAX_STOPS = 4
  /** How many friends a friends widget can be pointed at. */
  const val MOST_CHOSEN = 3
  /** How long the friends map stays on one stop. */
  private const val STOP_TURN_MS = 5 * 60_000L
  const val CYCLE = "turn"
  private const val OPEN_APP = "Open streetCryptid"
  private const val NO_FRIENDS = "No friends to show"
  private const val NO_POSITION = WidgetPainter.WAITING
}
