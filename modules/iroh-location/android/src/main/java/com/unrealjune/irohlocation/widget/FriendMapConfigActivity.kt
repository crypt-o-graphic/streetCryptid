package com.unrealjune.irohlocation.widget

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle
import android.widget.ArrayAdapter
import android.widget.ListView
import com.unrealjune.irohlocation.R
import org.json.JSONObject

/**
 * Picks whose map a one-friend widget shows. Lists names from the file the app writes for the
 * widgets, and stores the chosen endpoint id against the widget: an id, never a position.
 */
internal class FriendMapConfigActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val id =
      intent?.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
        ?: AppWidgetManager.INVALID_APPWIDGET_ID
    val result = Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id)
    // Backing out leaves the widget on whoever was heard from last.
    setResult(if (id == AppWidgetManager.INVALID_APPWIDGET_ID) RESULT_CANCELED else RESULT_OK, result)
    if (id == AppWidgetManager.INVALID_APPWIDGET_ID) return finish()

    val people = ArrayList<Pair<String?, String>>()
    people.add(null to getString(R.string.sc_widget_most_recent))
    runCatching {
      val friends = JSONObject(WidgetRefresher.dataFile(this).readText()).optJSONObject("friends")
      friends?.keys()?.forEach { endpoint ->
        val name = friends.optJSONObject(endpoint)?.optString("name").orEmpty()
        if (name.isNotBlank()) people.add(endpoint to name)
      }
    }
    people.subList(1, people.size).sortBy { it.second.lowercase() }

    title = getString(R.string.sc_widget_choose_friend)
    val list = ListView(this)
    list.adapter = ArrayAdapter(this, android.R.layout.simple_list_item_1, people.map { it.second })
    list.setOnItemClickListener { _, _, position, _ ->
      WidgetRefresher.chooseFriend(this, id, people[position].first)
      WidgetRefresher.refresh(this, "configured")
      finish()
    }
    setContentView(list)
  }
}
