import SwiftUI
import WidgetKit

/// The widget extension: the third process of the app (`docs/social/ONE-PATH.md`).
///
/// A refresh runs the app's own receive in the Rust core (`widgetReceive`,
/// `widget_receive.rs`) over the state the app keeps in the App Group: it pulls friends' newest
/// envelopes from the stash and the repeaters, opens them against the real sessions, and gets
/// back each friend's newest position. What it opens is kept where the app keeps it, so the app
/// is handed it later and nothing is opened twice.
///
/// ## What this file must never do
///
/// A friend's position is the current one and nothing else (one per friend, replaced by the
/// next, removed with the friend). So nothing here writes a position anywhere: not to the
/// defaults, not to a file, not into a log line. A timeline holds ONE entry, built from this
/// refresh, and no region is ever monitored for anyone.
///
/// ## What is not here yet
///
/// The design: a map, place names and the stops the friends map cycles through all need the
/// app's map tiles, which this process cannot read yet. This draws the data path only (who, and
/// how long ago), which is why the target is off unless `SC_WIDGET_EXTENSION=1` at prebuild
/// (`plugins/withFriendsWidgetExtension.js`).
///
/// Like the Location Push extension, this target is not part of the pod: this file,
/// `WakeShared.swift` and the generated bindings, linked against the same Rust library.

struct FriendRow: Identifiable {
  let id: String
  let name: String
  let sigil: String
  /// When their phone last sealed an envelope: the last proof it was alive.
  let sealed: Date
}

struct FriendsEntry: TimelineEntry {
  let date: Date
  let rows: [FriendRow]
  /// Shown in place of the rows when there are none to show.
  let note: String?
}

struct FriendsProvider: TimelineProvider {
  /// What one refresh may spend pulling. A widget's time is not documented; its memory is the
  /// tighter limit, and the pull was measured against that (`friend_peek.rs`).
  private static let pullBudgetMs: UInt64 = 12_000
  private static let refreshEvery: TimeInterval = 15 * 60

  func placeholder(in context: Context) -> FriendsEntry {
    FriendsEntry(date: Date(), rows: [], note: nil)
  }

  func getSnapshot(in context: Context, completion: @escaping (FriendsEntry) -> Void) {
    // The gallery and transitions: what is already held, never a dial.
    Task { completion(await Self.entry(pull: false)) }
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<FriendsEntry>) -> Void) {
    Task {
      let entry = await Self.entry(pull: !context.isPreview)
      completion(
        Timeline(entries: [entry], policy: .after(Date().addingTimeInterval(Self.refreshEvery))))
    }
  }

  private static func entry(pull: Bool) async -> FriendsEntry {
    let now = Date()
    let (seed, status) = WakeShared.identity()
    guard let seed, let root = WakeShared.movedStateRoot else {
      // Before the first unlock, or before the app has run since the state moved to the group.
      NSLog(
        "[sc-widget] not_ready keychain=\(status) state=\(WakeShared.movedStateRoot != nil)")
      return FriendsEntry(date: now, rows: [], note: "Open streetCryptid")
    }
    let read = await widgetReceive(
      stateRoot: root.path, identitySeed: seed, pull: pull, budgetMs: pullBudgetMs)
    NSLog(
      "[sc-widget] \(read.outcome) friends=\(read.friends.count) opened=\(read.opened) "
        + "answered=\(read.answered)/\(read.namespaces) ms=\(read.totalMs)")
    guard read.outcome != "not_ready" else {
      return FriendsEntry(date: now, rows: [], note: "Open streetCryptid")
    }
    let names = WidgetRoster.load()
    let rows = read.friends
      .sorted { $0.sealedMs > $1.sealedMs }
      .map { friend -> FriendRow in
        let known = names[friend.endpoint]
        return FriendRow(
          id: friend.endpoint,
          name: known?.name ?? String(friend.endpoint.prefix(6)),
          sigil: known?.sigil ?? "",
          sealed: Date(timeIntervalSince1970: Double(friend.sealedMs) / 1000))
      }
    return FriendsEntry(date: now, rows: rows, note: rows.isEmpty ? "No friends yet" : nil)
  }
}

struct FriendsWidgetView: View {
  @Environment(\.widgetFamily) private var family
  let entry: FriendsEntry

  var body: some View {
    let shown = entry.rows.prefix(family == .systemSmall ? 3 : 4)
    VStack(alignment: .leading, spacing: 6) {
      if let note = entry.note {
        Text(note).font(.caption).foregroundStyle(.secondary)
      }
      ForEach(shown) { row in
        HStack(spacing: 6) {
          Text(row.name).font(.system(.caption, design: .monospaced)).lineLimit(1)
          Spacer(minLength: 4)
          Text(row.sealed, style: .relative)
            .font(.system(.caption2, design: .monospaced))
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.trailing)
        }
      }
      Spacer(minLength: 0)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
  }
}

struct FriendsWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "sc.friends", provider: FriendsProvider()) { entry in
      if #available(iOS 17.0, *) {
        FriendsWidgetView(entry: entry).containerBackground(.background, for: .widget)
      } else {
        FriendsWidgetView(entry: entry).padding()
      }
    }
    .configurationDisplayName("Friends")
    .description("Who was last heard from, and when.")
    .supportedFamilies([.systemSmall, .systemMedium])
  }
}

@main
struct StreetCryptidWidgets: WidgetBundle {
  var body: some Widget { FriendsWidget() }
}
