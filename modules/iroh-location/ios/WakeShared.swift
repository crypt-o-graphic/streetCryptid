import Foundation
import Security

/// What the app and its Location Push Service Extension share, and nothing else.
///
/// This file is compiled into BOTH: the app (through the pod's source glob) and the extension
/// target (`plugins/withLocationPushExtension.js` adds it by path). It must not touch `UIKit`,
/// the node, or anything else only one of them has.
///
/// ## Why so little is shared
///
/// The extension is a second process, woken by a push while the app is suspended. It cannot open
/// the app's stores: they are claimed by the suspended app, and two processes ratcheting one
/// session is how keys get used twice. So the app sets aside what one publish needs in a wake kit
/// (`rust/src/wake_kit.rs`) and the extension spends from it. Three things cross:
///
/// - **the kit directory**, in the App Group container. The app writes `kit.bin`; the extension
///   writes `spent.bin`. Neither writes the other's file.
/// - **the identity secret**, in a Keychain item in the App Group's access group. The kit is
///   sealed under a key derived from it and every envelope is signed with it.
/// - **defaults** in the App Group suite: whether wakes are on, where telemetry goes, and the
///   extension's durable counters (`WakeExtensionLedger`).
enum WakeShared {
  /// `plugins/withLocationPushExtension.js` puts the same string in both targets' entitlements;
  /// its test reads this line.
  static let appGroup = "group.com.unrealjune.streetcryptid"

  static let enabledKey = "sc.wake.enabled"
  static let otelEndpointKey = "sc.otel.endpoint"
  static let otelInstanceKey = "sc.otel.instance_id"

  /// `nil` when the build has no App Group entitlement (an unsigned simulator build, or a profile
  /// made before the group was added). Everything here then does nothing, and says so once.
  static let defaults: UserDefaults? = UserDefaults(suiteName: appGroup)

  static var container: URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup)
  }

  /// Where the wake kit lives. Created on first use, excluded from backups: a restored kit would
  /// hold keys the ratchet has moved past.
  static var kitDirectory: URL? {
    guard let base = container else { return nil }
    var dir = base.appendingPathComponent("wake-kit", isDirectory: true)
    if !FileManager.default.fileExists(atPath: dir.path) {
      // Readable with the phone locked in a pocket, which is the whole scenario.
      try? FileManager.default.createDirectory(
        at: dir, withIntermediateDirectories: true,
        attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try? dir.setResourceValues(values)
    }
    return dir
  }

  // MARK: The node's state directory (docs/social/ONE-PATH.md)

  /// Where the node's state lives once it is shared: sessions, the publish counter, the gate,
  /// the outbox, who we share with. Every process in the group runs the same send and receive
  /// against it, under the lock the Rust core takes (`durable::StateLock`).
  static var sharedStateRoot: URL? {
    container?.appendingPathComponent("state", isDirectory: true)
  }

  /// Written once the state is in the group, and never removed. Its presence is the whole
  /// decision: a process that sees it uses the group, one that does not uses what it always did.
  private static var stateMovedMarker: URL? {
    container?.appendingPathComponent("state.moved", isDirectory: false)
  }

  /// The shared state root, for a process that must not move anything (the extension): `nil`
  /// until the app has put the state there.
  static var movedStateRoot: URL? {
    guard let marker = stateMovedMarker, let shared = sharedStateRoot,
      FileManager.default.fileExists(atPath: marker.path)
    else { return nil }
    return shared
  }

  /// What `resolveStateRoot` did, for `device.health` (`wake.state_root`).
  private(set) static var stateRootOutcome = "unresolved"

  /// The state root the app uses, moving `legacy` (Application Support) into the group the first
  /// time. Call from the app only, before any node exists in the process; the answer is the same
  /// for the life of the process.
  ///
  /// The move is ONE rename, so there is no moment with half the state in each place, and the
  /// marker is written after it. Every branch that cannot finish leaves the app on the directory
  /// it was already using. Nothing here deletes or creates state: losing the sessions desyncs
  /// every friend at once, and minting over them is worse.
  ///
  /// - marker present: the group. Even if the directory is somehow gone, a second copy in
  ///   Application Support (a restored or downgraded build's) must not come back to life.
  /// - no legacy directory: a fresh install, or a move whose marker did not land. The group.
  /// - legacy and no group directory: rename, then mark.
  /// - both, with no marker: nothing we wrote. Stay on legacy and say so.
  static func resolveStateRoot(legacy: URL) -> URL {
    let fm = FileManager.default
    guard let shared = sharedStateRoot, let marker = stateMovedMarker else {
      stateRootOutcome = "legacy:no-group"
      return legacy
    }
    if fm.fileExists(atPath: marker.path) {
      stateRootOutcome = "group"
      return shared
    }
    let hasLegacy = fm.fileExists(atPath: legacy.path)
    let hasShared = fm.fileExists(atPath: shared.path)
    if hasLegacy && hasShared {
      stateRootOutcome = "legacy:both-exist"
      NSLog("[iroh-location] state: both roots exist and none is marked; staying where we were")
      return legacy
    }
    if hasLegacy {
      do {
        try fm.moveItem(at: legacy, to: shared)
      } catch {
        stateRootOutcome = "legacy:move-failed"
        NSLog("[iroh-location] state: could not move to the group: %@", error.localizedDescription)
        return legacy
      }
    }
    // A directory that arrived by rename keeps its own attributes; one made here needs them.
    // Readable with the phone locked in a pocket, and never restored from a backup: a restored
    // session would rewind send counters into key reuse.
    try? fm.createDirectory(
      at: shared, withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
    var dir = shared
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? dir.setResourceValues(values)
    guard fm.createFile(atPath: marker.path, contents: Data(), attributes: [.protectionKey: FileProtectionType.none])
    else {
      // The state is in the group and nothing says so. The next launch finds no legacy
      // directory and lands here again, so this is the right answer both times.
      stateRootOutcome = hasLegacy ? "group:moved-unmarked" : "group:new-unmarked"
      return shared
    }
    stateRootOutcome = hasLegacy ? "group:moved" : "group:new"
    return shared
  }

  /// The app's kit file (`wake_kit.rs` `KIT_FILE`). Only for "is there one" and for deleting it.
  static var kitFile: URL? { kitDirectory?.appendingPathComponent("kit.bin") }

  /// Where the extension's Rust exporter keeps batches it could not send. Its own directory: two
  /// processes draining one spool would send every batch twice.
  static var extensionSpoolDirectory: URL? {
    container?.appendingPathComponent("Library/Caches/otel-spool-wake", isDirectory: true)
  }

  // MARK: - The identity secret

  private static let identityService = "com.unrealjune.streetcryptid.wake-identity"
  private static let identityAccount = "identity"

  private static var identityQuery: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: identityService,
      kSecAttrAccount as String: identityAccount,
      // An App Group doubles as a Keychain access group for every target that has it.
      kSecAttrAccessGroup as String: appGroup,
    ]
  }

  /// Put the identity secret where the extension can read it. The app calls this; the identity
  /// never changes, so a copy cannot go stale. Returns the Keychain's status.
  @discardableResult
  static func saveIdentity(_ seed: Data) -> OSStatus {
    let (existing, _) = identity()
    if existing == seed { return errSecSuccess }
    SecItemDelete(identityQuery as CFDictionary)
    var attributes = identityQuery
    attributes[kSecValueData as String] = seed
    // Same class as the app's own copy (`KeychainDeviceSecrets`): readable locked, never backed up.
    attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    return SecItemAdd(attributes as CFDictionary, nil)
  }

  static func removeIdentity() {
    SecItemDelete(identityQuery as CFDictionary)
  }

  /// The identity secret and the Keychain's status. `errSecInteractionNotAllowed` is a phone not
  /// unlocked since it booted; `errSecItemNotFound` an app that has not shared it yet;
  /// `errSecMissingEntitlement` (-34018) a build without the App Group.
  static func identity() -> (Data?, OSStatus) {
    var query = identityQuery
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    return (status == errSecSuccess ? item as? Data : nil, status)
  }
}

/// The extension's durable account of itself, in the App Group's defaults.
///
/// Counters and not only spans, for the reason `BackgroundWakeLedger` exists: the wakes that
/// matter most are the ones that end before they can ship anything. A push that iOS delivered and
/// then killed, or one that found no kit, still moves a number here, and the app reports the
/// numbers on its next `device.health` as `wake.ext_*`.
///
/// The extension writes; the app reads and resets. `open` is never reset: it is how the next wake
/// learns that the last one never recorded an ending.
enum WakeExtensionLedger {
  private static let prefix = "sc.wake.ext."
  private static var defaults: UserDefaults? { WakeShared.defaults }

  /// Counted outcomes. Anything else lands in `other`.
  private static let counted: Set<String> = [
    "published", "unsent", "stale_kit", "no_kit", "kit_expired", "kit_used_up", "all_lapsed",
    "kit_unreadable", "no_position", "seal_failed", "disabled", "locked", "no_identity",
    "no_container", "low_battery", "deadline", "terminated",
    // The drain's own (`wake_drain.rs`).
    "nothing_due", "not_ready", "suspended", "failed",
  ]
  private static let counters =
    ["begun", "ended", "died", "other", "fix_fresh", "iroh_finished", "iroh_fetched"]
    + counted.sorted()
  private static let gauges = ["wall_ms_total", "wall_ms_max", "footprint_peak_max"]

  private static func bump(_ name: String, by amount: Int = 1) {
    guard let defaults else { return }
    defaults.set(defaults.integer(forKey: prefix + name) + amount, forKey: prefix + name)
  }

  private static func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

  /// A wake has started. Returns how many earlier wakes began and never ended, and how long ago
  /// the last one began.
  static func begin() -> (unfinished: Int, sinceLastS: UInt64?) {
    guard let defaults else { return (0, nil) }
    let unfinished = defaults.integer(forKey: prefix + "open")
    if unfinished > 0 { bump("died", by: unfinished) }
    let last = defaults.object(forKey: prefix + "last_at_ms") as? Double
    defaults.set(1, forKey: prefix + "open")
    defaults.set(nowMs(), forKey: prefix + "last_at_ms")
    bump("begun")
    return (unfinished, last.map { UInt64(max(0, nowMs() - $0) / 1000) })
  }

  struct Ending {
    var outcome: String
    var freshFix = false
    var iroh = "none"
    var irohFinished: UInt32 = 0
    var irohFetched: UInt32 = 0
    var ticketsLeft: UInt32?
    var kitAgeMs: UInt64?
    var wallMs: UInt64 = 0
    var footprintPeak: UInt64?
    var error: String?
  }

  static func end(_ ending: Ending) {
    guard let defaults else { return }
    bump("ended")
    bump(counted.contains(ending.outcome) ? ending.outcome : "other")
    if ending.freshFix { bump("fix_fresh") }
    if ending.irohFinished > 0 { bump("iroh_finished") }
    if ending.irohFetched > 0 { bump("iroh_fetched") }
    bump("wall_ms_total", by: Int(ending.wallMs))
    if Int(ending.wallMs) > defaults.integer(forKey: prefix + "wall_ms_max") {
      defaults.set(Int(ending.wallMs), forKey: prefix + "wall_ms_max")
    }
    if let peak = ending.footprintPeak,
      Int(peak) > defaults.integer(forKey: prefix + "footprint_peak_max")
    {
      defaults.set(Int(peak), forKey: prefix + "footprint_peak_max")
    }
    defaults.set(ending.outcome, forKey: prefix + "last_outcome")
    defaults.set(ending.iroh, forKey: prefix + "last_iroh")
    if let left = ending.ticketsLeft { defaults.set(Int(left), forKey: prefix + "last_tickets_left") }
    if let age = ending.kitAgeMs { defaults.set(Int(age), forKey: prefix + "last_kit_age_ms") }
    if let error = ending.error {
      defaults.set(String(error.prefix(160)), forKey: prefix + "last_error")
    } else {
      defaults.removeObject(forKey: prefix + "last_error")
    }
    defaults.set(0, forKey: prefix + "open")
  }

  /// For the app's `device.health`: every counter as `ext_<name>`, plus what the last wake said.
  static func snapshot(into out: inout [String: Any]) {
    guard let defaults else {
      out["ext_available"] = false
      return
    }
    out["ext_available"] = true
    for name in counters + gauges {
      out["ext_" + name] = defaults.integer(forKey: prefix + name)
    }
    if let last = defaults.object(forKey: prefix + "last_at_ms") as? Double {
      out["ext_last_age_ms"] = Int(max(0, nowMs() - last))
    }
    for name in ["last_outcome", "last_iroh", "last_error"] {
      if let value = defaults.string(forKey: prefix + name) { out["ext_" + name] = value }
    }
    for name in ["last_tickets_left", "last_kit_age_ms"] {
      if let value = defaults.object(forKey: prefix + name) as? Int { out["ext_" + name] = value }
    }
  }

  /// Clear the counters, with `BackgroundWakeLedger.reset()`. The `last_*` values and `open` stay.
  static func reset() {
    guard let defaults else { return }
    for name in counters + gauges { defaults.removeObject(forKey: prefix + name) }
  }
}

/// The widget extension's durable account of itself, in the App Group's defaults, reported by the
/// app on its next `device.health` as `wake.widget_*`.
///
/// A widget has about 30 MB and draws maps with the app's own renderer, and a pass iOS kills for
/// memory writes no log line and ships nothing. So a pass is counted when it begins and when it
/// ends, and one that began in a process that is gone is counted by the next (`widget_died`),
/// with how far it had got: `died_core` in the receive and the tiles, `died_draw` in the maps.
///
/// WidgetKit runs several passes at once in one process, so what is open is a count beside the
/// process that opened it; another process finding it non-zero is what a death looks like. The
/// widget writes; the app reads and resets. The open marks are never reset.
enum WidgetLedger {
  private static let prefix = "sc.widget."
  private static var defaults: UserDefaults? { WakeShared.defaults }
  private static let lock = NSLock()

  private static let counters = [
    "begun", "ended", "died", "died_core", "died_draw", "not_ready", "maps_drawn", "maps_failed",
  ]
  private static let gauges = [
    "wall_ms_total", "wall_ms_max", "footprint_peak_max", "died_footprint_max",
    // Where a pass's time and memory went: the pull, the tiles, the drawing; the peak when the
    // core answered (against `footprint_peak_max`, which includes the drawing); and how many
    // friends' trails were asked for and answered.
    "pull_ms_total", "pull_ms_max", "tiles_ms_total", "tiles_ms_max", "draw_ms_total",
    "core_peak_max", "namespaces", "answered",
  ]

  private static func bump(_ defaults: UserDefaults, _ name: String, by amount: Int = 1) {
    guard amount != 0 else { return }
    defaults.set(defaults.integer(forKey: prefix + name) + amount, forKey: prefix + name)
  }

  private static func raise(_ defaults: UserDefaults, _ name: String, to value: Int) {
    if value > defaults.integer(forKey: prefix + name) {
      defaults.set(value, forKey: prefix + name)
    }
  }

  private static func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

  /// A pass has started.
  static func begin() {
    guard let defaults else { return }
    lock.lock()
    defer { lock.unlock() }
    let pid = Int(getpid())
    let open = defaults.integer(forKey: prefix + "open")
    if defaults.integer(forKey: prefix + "open_pid") != pid {
      if open > 0 {
        // Passes another process began and never ended: it was killed inside them.
        bump(defaults, "died", by: open)
        bump(
          defaults, defaults.integer(forKey: prefix + "open_drawing") > 0 ? "died_draw" : "died_core",
          by: open)
        raise(defaults, "died_footprint_max", to: defaults.integer(forKey: prefix + "open_footprint"))
      }
      defaults.set(pid, forKey: prefix + "open_pid")
      defaults.set(0, forKey: prefix + "open")
      defaults.set(0, forKey: prefix + "open_drawing")
      defaults.set(0, forKey: prefix + "open_footprint")
    }
    bump(defaults, "open")
    bump(defaults, "begun")
    defaults.set(nowMs(), forKey: prefix + "last_at_ms")
  }

  /// The core has answered and the maps are about to be drawn, at this footprint. It is the
  /// last reading a pass killed while drawing leaves behind.
  static func drawing(footprint: UInt64) {
    guard let defaults else { return }
    lock.lock()
    defer { lock.unlock() }
    bump(defaults, "open_drawing")
    raise(defaults, "open_footprint", to: Int(footprint))
  }

  /// A pass has ended. `drawing` says whether it reached `drawing(footprint:)`.
  static func end(
    outcome: String, drawing: Bool, mapsDrawn: Int, mapsFailed: Int, wallMs: Int,
    footprintPeak: UInt64, pullMs: Int = 0, tilesMs: Int = 0, drawMs: Int = 0,
    corePeak: UInt64 = 0, namespaces: Int = 0, answered: Int = 0
  ) {
    guard let defaults else { return }
    lock.lock()
    defer { lock.unlock() }
    bump(defaults, "ended")
    if outcome == "not_ready" { bump(defaults, "not_ready") }
    bump(defaults, "maps_drawn", by: mapsDrawn)
    bump(defaults, "maps_failed", by: mapsFailed)
    bump(defaults, "wall_ms_total", by: wallMs)
    raise(defaults, "wall_ms_max", to: wallMs)
    raise(defaults, "footprint_peak_max", to: Int(footprintPeak))
    bump(defaults, "pull_ms_total", by: pullMs)
    raise(defaults, "pull_ms_max", to: pullMs)
    bump(defaults, "tiles_ms_total", by: tilesMs)
    raise(defaults, "tiles_ms_max", to: tilesMs)
    bump(defaults, "draw_ms_total", by: drawMs)
    raise(defaults, "core_peak_max", to: Int(corePeak))
    bump(defaults, "namespaces", by: namespaces)
    bump(defaults, "answered", by: answered)
    defaults.set(outcome, forKey: prefix + "last_outcome")
    defaults.set(Int(footprintPeak), forKey: prefix + "last_footprint_peak")
    if defaults.integer(forKey: prefix + "open_pid") == Int(getpid()) {
      let open = max(0, defaults.integer(forKey: prefix + "open") - 1)
      defaults.set(open, forKey: prefix + "open")
      if drawing {
        defaults.set(
          max(0, defaults.integer(forKey: prefix + "open_drawing") - 1),
          forKey: prefix + "open_drawing")
      }
      if open == 0 { defaults.set(0, forKey: prefix + "open_footprint") }
    }
  }

  /// For the app's `device.health`: every counter as `widget_<name>`, plus what the last pass
  /// said. `widget_open` above zero with an old `widget_last_age_ms` is a death not yet counted.
  static func snapshot(into out: inout [String: Any]) {
    guard let defaults else { return }
    for name in counters + gauges {
      out["widget_" + name] = defaults.integer(forKey: prefix + name)
    }
    out["widget_open"] = defaults.integer(forKey: prefix + "open")
    if let last = defaults.object(forKey: prefix + "last_at_ms") as? Double {
      out["widget_last_age_ms"] = Int(max(0, nowMs() - last))
    }
    if let outcome = defaults.string(forKey: prefix + "last_outcome") {
      out["widget_last_outcome"] = outcome
    }
    if let peak = defaults.object(forKey: prefix + "last_footprint_peak") as? Int {
      out["widget_last_footprint_peak"] = peak
    }
  }

  /// Clear the counters, with `BackgroundWakeLedger.reset()`. The `last_*` and open marks stay.
  static func reset() {
    guard let defaults else { return }
    for name in counters + gauges { defaults.removeObject(forKey: prefix + name) }
  }
}

/// Friends' names for the widget, which has no other way to learn them: the app's friend list
/// is JavaScript's. Names and sigils only, keyed by endpoint id. Never a position: those stay in
/// the session store, one per friend (`widget_receive.rs`).
///
/// Only the app writes it (`setWidgetRoster`); the widget reads it on each refresh.
enum WidgetRoster {
  struct Friend: Codable {
    let name: String
    let sigil: String?
    let color: String?
  }

  /// What the app hands its widgets: who the friends are by name, where the map tiles come
  /// from, and the hexes we have walked. Nothing in it says where a friend is.
  private struct Contents: Codable {
    let friends: [String: Friend]
  }

  /// The file, which the Rust core reads too (`widget_scene.rs`).
  static var file: URL? {
    WakeShared.container?.appendingPathComponent("widget-roster.json")
  }

  /// Where the core keeps the map tiles a widget is drawing from.
  static var tileCache: URL? {
    WakeShared.container?.appendingPathComponent("Library/Caches/widget-tiles", isDirectory: true)
  }

  /// Replace the file with `json`: `{tileUrl, friends: {endpoint id: {name, sigil, color}},
  /// explored, week, theme}`. Returns whether it was written. Refused when it has no `friends`.
  static func save(json: String) -> Bool {
    guard let file, let data = json.data(using: .utf8),
      (try? JSONDecoder().decode(Contents.self, from: data)) != nil
    else { return false }
    return (try? data.write(to: file, options: .atomic)) != nil
  }

  static func load() -> [String: Friend] {
    guard let file, let data = try? Data(contentsOf: file),
      let contents = try? JSONDecoder().decode(Contents.self, from: data)
    else { return [:] }
    return contents.friends
  }
}
