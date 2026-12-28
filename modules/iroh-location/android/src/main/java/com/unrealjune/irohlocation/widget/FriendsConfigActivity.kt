package com.unrealjune.irohlocation.widget

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.TextView
import com.unrealjune.irohlocation.R

/**
 * Picks whom a friends widget shows: up to three, drawn in this list's order. Ticking nobody
 * (or "Show latest") leaves the widget on the three heard from last. Stores endpoint ids against
 * the widget, never a position.
 */
internal class FriendsConfigActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val id =
      intent?.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
        ?: AppWidgetManager.INVALID_APPWIDGET_ID
    val result = Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id)
    // Backing out changes nothing.
    setResult(if (id == AppWidgetManager.INVALID_APPWIDGET_ID) RESULT_CANCELED else RESULT_OK, result)
    if (id == AppWidgetManager.INVALID_APPWIDGET_ID) return finish()

    val people =
      WidgetRefresher.roster(this)
        .filter { it.value.name.isNotBlank() }
        .map { it.key to it.value.name }
        .sortedBy { it.second.lowercase() }
    val most = WidgetRefresher.MOST_CHOSEN

    title = getString(R.string.sc_widget_choose_friends)
    val density = resources.displayMetrics.density
    fun dp(v: Int) = (v * density).toInt()
    val hint = TextView(this).apply { setPadding(dp(24), dp(8), dp(24), dp(8)) }
    val list = ListView(this)
    list.choiceMode = ListView.CHOICE_MODE_MULTIPLE
    list.adapter =
      ArrayAdapter(this, android.R.layout.simple_list_item_multiple_choice, people.map { it.second })
    // Someone chosen before who has since left the roster is not in the list, and so is dropped.
    val before = WidgetRefresher.chosenFriends(this, id)
    people.forEachIndexed { index, person -> if (person.first in before) list.setItemChecked(index, true) }
    fun say() {
      val count = list.checkedItemCount
      hint.text =
        if (count == 0) getString(R.string.sc_widget_latest_hint)
        else getString(R.string.sc_widget_chosen_hint, count, most)
    }
    list.setOnItemClickListener { _, _, position, _ ->
      // A fourth tick does not take.
      if (list.checkedItemCount > most) list.setItemChecked(position, false)
      say()
    }
    say()

    fun save(endpoints: List<String>) {
      WidgetRefresher.chooseFriends(this, id, endpoints)
      WidgetRefresher.refresh(this, "configured")
      finish()
    }
    val latest =
      Button(this, null, android.R.attr.buttonBarButtonStyle).apply {
        text = getString(R.string.sc_widget_show_latest)
        setOnClickListener { save(emptyList()) }
      }
    val done =
      Button(this, null, android.R.attr.buttonBarButtonStyle).apply {
        text = getString(R.string.sc_widget_done)
        setOnClickListener {
          val checked = list.checkedItemPositions
          save(people.filterIndexed { index, _ -> checked.get(index) }.map { it.first })
        }
      }
    val buttons =
      LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.END
        setPadding(dp(12), 0, dp(12), dp(4))
        addView(latest)
        addView(done)
      }
    val root = LinearLayout(this)
    root.orientation = LinearLayout.VERTICAL
    root.addView(hint)
    root.addView(list, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
    root.addView(buttons)
    setContentView(root)
  }
}
