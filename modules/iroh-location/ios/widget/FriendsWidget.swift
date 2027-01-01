import AppIntents
import SwiftUI
import WidgetKit

/// The app's widgets: the third process of the app, and the second that receives.
///
/// Every widget here is one call into the Rust core (`widgetScene`, `widget_scene.rs`): pull
/// friends' newest envelopes, open them against the sessions in the App Group with the app's
/// own receive, name where each friend is, and say what each map shows. The maps are then
/// drawn by the app's own map code (`WidgetMapBridge`, `cpp/widget-map`,
/// `src/features/map/widget`), in the colours the app is set to. This file lays those
/// pictures out and draws text and markers over them.
///
/// The widgets need iOS 17 (the target says so; the app itself still runs on 16.4, where
/// they are simply not offered).
///
/// It writes no position anywhere. What a widget shows is what the session store holds (one
/// position per friend, replaced by the next), and the map tiles the core keeps are only the
/// ones those positions need. Nothing here may monitor a region for a friend, keep where
/// they have been, or send a coordinate to a geocoder: place names come out of the map tiles.

// MARK: - What a widget shows

struct Friend: Identifiable {
  let id: String
  let name: String
  let sigil: String
  let color: Color
  let place: String?
  let sealed: Date
  let parked: Bool
  let distanceM: Double?

  /// Not heard from for two hours (`MOVING_SILENCE_WINDOW_MS`): drawn dimmed.
  func quiet(at now: Date) -> Bool { now.timeIntervalSince(sealed) > 2 * 60 * 60 }
}

struct MapPicture {
  /// Nil for a map asked for without a picture.
  let image: UIImage?
  /// In points.
  let size: CGSize
  let place: String?
  let pins: [(id: String, at: CGPoint)]
  let you: CGPoint?
  let exploredPct: Int
}

struct Scene {
  var friends: [Friend] = []
  var ownPlace: String?
  var maps: [MapPicture] = []
  var week: [Int] = []
  /// The app's chrome colours for the scheme it is set to, by token name; empty until the
  /// app has written them.
  var chrome: (light: [String: String], dark: [String: String]) = ([:], [:])
  /// Shown in place of content: the app has not run yet, or there is nobody to show.
  var note: String?

  func friend(_ id: String) -> Friend? { friends.first { $0.id == id } }

  /// A widget's own colours: the app's chrome for its scheme, and the default scheme's
  /// before the app has said.
  func tone(_ dark: Bool) -> Tone {
    let tokens = dark ? chrome.dark : chrome.light
    let color = { (token: String, fallback: Color) in tokens[token].map(Color.init(hex:)) ?? fallback }
    return Tone(
      ink: color("ink", dark ? Palette.darkInk : Palette.ink),
      steel: color("steel", dark ? Palette.darkSteel : Palette.steel),
      panel: color("panel", dark ? Palette.darkPanel : Palette.panel),
      ground: color("bg", dark ? Palette.darkGround : Palette.ground),
      seg: color("seg", dark ? Palette.darkSeg : Palette.seg),
      line: dark ? color("ink", Palette.darkInk) : Palette.navy)
  }
}

struct Tone {
  let ink: Color
  let steel: Color
  let panel: Color
  let ground: Color
  /// A coverage segment or a day's bar with nothing in it.
  let seg: Color
  /// The dashed edge of a parked friend's card.
  let line: Color
}

struct Entry: TimelineEntry {
  let date: Date
  let scene: Scene
  /// Which of the scene's maps this entry shows (the friends map cycles).
  var stop = 0
  /// The friend a tile was set to show; `nil` is whoever was heard from last.
  var chosen: String?
  /// The friends a row was set to show, in the order chosen; empty is the latest three.
  var picked: [String] = []
}

enum Palette {
  static let fern = Color(hex: "#4CFFAB")
  static let navy = Color(hex: "#07131F")
  static let ink = Color(hex: "#152633")
  static let steel = Color(hex: "#4D6675")
  static let panel = Color.white
  static let ground = Color(hex: "#ECF0F4")
  static let seg = Color(hex: "#D3DDE3")
  static let darkInk = Color(hex: "#DCEBF0")
  static let darkSteel = Color(hex: "#8AA6B2")
  static let darkPanel = Color(hex: "#0B1826")
  static let darkGround = Color(hex: "#09121E")
  static let darkSeg = Color(hex: "#1F3A4F")
}

extension Color {
  init(hex: String) {
    // `#rrggbb`, or `#rrggbbaa` as the app writes its chrome.
    let digits = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
    var value: UInt64 = 0
    Scanner(string: digits).scanHexInt64(&value)
    let alpha = digits.count == 8 ? Double(value & 0xff) / 255 : 1
    if digits.count == 8 { value >>= 8 }
    self.init(
      red: Double((value >> 16) & 0xff) / 255, green: Double((value >> 8) & 0xff) / 255,
      blue: Double(value & 0xff) / 255, opacity: alpha)
  }
}

// MARK: - Loading

enum Loader {
  private static let pullBudgetMs: UInt64 = 8_000
  /// Pixels per point for a map. Two, whatever the screen: a widget has about 30 MB.
  static let mapScale: CGFloat = 2

  static func ask(
    _ kind: String, _ size: CGSize, dark: Bool, friend: String? = nil, stops: UInt32 = 1,
    list: (base: CGFloat, row: CGFloat, rows: Int)? = nil
  ) -> WidgetAsk {
    WidgetAsk(
      kind: kind, friend: friend, width: UInt32(size.width * mapScale),
      height: UInt32(size.height * mapScale), scale: Float(mapScale), dark: dark,
      maxStops: stops,
      listBase: UInt32((list?.base ?? 0) * mapScale), listRow: UInt32((list?.row ?? 0) * mapScale),
      listRows: UInt32(list?.rows ?? 0))
  }

  /// One pass at a time. WidgetKit asks every placed widget for its timeline together, and
  /// each ask was a pull of its own: eight widgets were eight endpoints, 2 s each on a
  /// simulator with one friend (2026-12-29), and their memory at once when they overlapped.
  private actor Turn {
    private var busy = false
    private var waiting: [CheckedContinuation<Void, Never>] = []
    func enter() async {
      guard busy else { return busy = true }
      await withCheckedContinuation { waiting.append($0) }
    }
    func leave() {
      if waiting.isEmpty { busy = false } else { waiting.removeFirst().resume() }
    }
  }
  private static let turn = Turn()
  /// At most one dial a minute, whichever widget asks first: the rest read what it opened
  /// (the sessions hold it). Kept in the group, so a new extension process knows too.
  private static let pullEvery: TimeInterval = 60
  private static let pulledAtKey = "sc.widget.pulled_at"

  static func load(_ asks: [WidgetAsk], pull: Bool) async -> Scene {
    await turn.enter()
    let scene = await loadInTurn(asks, pull: pull)
    await turn.leave()
    return scene
  }

  private static func loadInTurn(_ asks: [WidgetAsk], pull wanted: Bool) async -> Scene {
    let pulledAt = WakeShared.defaults?.double(forKey: pulledAtKey) ?? 0
    let sincePull = Date().timeIntervalSince1970 - pulledAt
    // A clock that went backwards must not stop the pulls.
    let pull = wanted && !(0..<pullEvery).contains(sincePull)
    // Counted before anything else: a pass iOS kills leaves nothing but this (`WidgetLedger`).
    WidgetLedger.begin()
    let began = Date()
    // What the core and the drawing report, for the ledger: zero on a pass that got to neither.
    var (pullMs, tilesMs, drawnMs, namespaces, answered) = (0, 0, 0, 0, 0)
    var coreAt: UInt64 = 0
    let finish = { (outcome: String, drawing: Bool, drawn: Int, failed: Int) in
      WidgetLedger.end(
        outcome: outcome, drawing: drawing, mapsDrawn: drawn, mapsFailed: failed,
        wallMs: Int(Date().timeIntervalSince(began) * 1000),
        footprintPeak: ProcessFootprint.peak,
        pullMs: pullMs, tilesMs: tilesMs, drawMs: drawnMs, corePeak: coreAt,
        namespaces: namespaces, answered: answered)
    }
    let (seed, status) = WakeShared.identity()
    guard let seed, let root = WakeShared.movedStateRoot, let data = WidgetRoster.file,
      let cache = WidgetRoster.tileCache
    else {
      // Before the first unlock, or before the app has run since the state moved to the group.
      NSLog("[sc-widget] not_ready keychain=\(status) state=\(WakeShared.movedStateRoot != nil)")
      finish("not_ready", false, 0, 0)
      return Scene(note: "Open streetCryptid")
    }
    var scene = await widgetScene(
      stateRoot: root.path, identitySeed: seed, dataPath: data.path, cacheDir: cache.path,
      pull: pull, budgetMs: pullBudgetMs, asks: asks)
    let read = scene.read
    if read.outcome == "pulled" {
      WakeShared.defaults?.set(Date().timeIntervalSince1970, forKey: pulledAtKey)
    }
    (pullMs, tilesMs) = (Int(read.totalMs), Int(scene.totalMs))
    (namespaces, answered) = (Int(read.namespaces), Int(read.answered))
    guard read.outcome != "not_ready" else {
      NSLog("[sc-widget] not_ready friends=\(scene.friends.count)")
      finish("not_ready", false, 0, 0)
      return Scene(note: "Open streetCryptid")
    }
    // The maps leave the scene here, so that each one's tiles go as soon as it is drawn.
    var maps = scene.maps
    scene.maps = []
    let (count, afterCore) = (maps.count, ProcessFootprint.now)
    let corePeak = ProcessFootprint.peak
    coreAt = corePeak
    WidgetLedger.drawing(footprint: afterCore)
    let megabytes = { (bytes: UInt64) in String(format: "%.1f", Double(bytes) / 1_048_576) }
    var pictures: [MapPicture] = []
    var (drawMs, engineMs, tileBytes, drawn, wanted) = (0.0, 0.0, 0, 0, 0)
    while !maps.isEmpty {
      let map = maps.removeFirst()
      tileBytes += map.tiles.reduce(0) { $0 + $1.count }
      wanted += map.width > 0 && map.height > 0 ? 1 : 0
      // One map at a time, each in a pool of its own: nothing of one is still held while the
      // next is drawn except its finished picture.
      autoreleasepool {
        guard let picture = picture(map) else { return }
        pictures.append(picture.shown)
        drawMs += picture.drawMs
        engineMs += picture.engineMs
        drawn += picture.drawMs > 0 ? 1 : 0
      }
    }
    drawnMs = Int(engineMs + drawMs)
    finish(read.outcome, true, drawn, wanted - drawn)
    NSLog(
      "[sc-widget] \(read.outcome) friends=\(scene.friends.count) opened=\(read.opened) "
        + "answered=\(read.answered)/\(read.namespaces) maps=\(count) drawn=\(drawn) "
        + "tile_kb=\(tileBytes / 1024) ms=\(read.totalMs)+\(scene.totalMs)"
        + "+\(Int(engineMs))+\(Int(drawMs)) "
        + "core_mb=\(megabytes(afterCore)) core_peak_mb=\(megabytes(corePeak)) end_mb=\(megabytes(ProcessFootprint.now)) "
        + "peak_mb=\(megabytes(ProcessFootprint.peak)) pid=\(getpid())")
    return Scene(
      friends: scene.friends.map { friend in
        Friend(
          id: friend.endpoint,
          name: friend.name.isEmpty ? String(friend.endpoint.prefix(6)) : friend.name,
          sigil: friend.sigil,
          color: friend.color.isEmpty ? Palette.fern : Color(hex: friend.color),
          place: friend.place,
          sealed: Date(timeIntervalSince1970: Double(friend.position.sealedMs) / 1000),
          parked: friend.position.state == 2,
          distanceM: friend.distanceM)
      },
      ownPlace: scene.ownPlace,
      maps: pictures,
      week: scene.week.map(Int.init),
      chrome: (scene.chrome.light, scene.chrome.dark),
      note: nil)
  }

  /// One map, drawn. A map asked for without a picture (a Lock Screen gauge) has none, and
  /// one that cannot be drawn is left out: the widget then says it is waiting.
  private static func picture(_ map: WidgetMap) -> (shown: MapPicture, drawMs: Double, engineMs: Double)? {
    let point = { (x: Float, y: Float) in
      CGPoint(x: CGFloat(x) / mapScale, y: CGFloat(y) / mapScale)
    }
    let shown = { (image: UIImage?, size: CGSize) in
      MapPicture(
        image: image, size: size, place: map.place,
        pins: map.pins.map { (id: $0.endpoint, at: point($0.x, $0.y)) },
        you: map.you.flatMap { $0.count == 2 ? point($0[0], $0[1]) : nil },
        exploredPct: Int(map.exploredPct))
    }
    guard map.width > 0, map.height > 0 else { return (shown(nil, .zero), 0, 0) }
    // Drawn by the core, with the renderer the app's own map uses (`widget_picture.rs`).
    let began = Date()
    guard let drawn = drawWidgetMap(request: map.request, tiles: map.tiles),
      drawn.rgba.count == Int(drawn.width) * Int(drawn.height) * 4,
      let provider = CGDataProvider(data: drawn.rgba as CFData),
      let image = CGImage(
        width: Int(drawn.width), height: Int(drawn.height), bitsPerComponent: 8,
        bitsPerPixel: 32,
        bytesPerRow: Int(drawn.width) * 4, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
        provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
    else {
      NSLog("[sc-widget] map not_drawn \(map.width)x\(map.height)")
      return nil
    }
    return (
      shown(
        UIImage(cgImage: image, scale: mapScale, orientation: .up),
        // The size asked for, which the picture is unless the renderer had less to give.
        CGSize(width: CGFloat(map.width) / mapScale, height: CGFloat(map.height) / mapScale)),
      // There is no engine to start any more; the draw is the whole cost.
      max(0.001, Date().timeIntervalSince(began) * 1000), 0
    )
  }
}

/// What iOS's memory limit counts for this process (`phys_footprint`), in bytes, and the most
/// it has ever been.
enum ProcessFootprint {
  private static func info() -> task_vm_info_data_t? {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(
      MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
    let result = withUnsafeMutablePointer(to: &info) {
      $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
        task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
      }
    }
    return result == KERN_SUCCESS ? info : nil
  }

  static var now: UInt64 { info()?.phys_footprint ?? 0 }
  static var peak: UInt64 { UInt64(max(0, info()?.ledger_phys_footprint_peak ?? 0)) }
}

/// One provider for every widget: what differs is what each asks the core to draw.
struct Provider: TimelineProvider {
  /// The asks for a family and its size.
  let asks: (WidgetFamily, CGSize) -> [WidgetAsk]
  /// How long each of several maps stays up before the next (the friends map).
  var dwell: TimeInterval = 0
  private static let refreshEvery: TimeInterval = 15 * 60

  func placeholder(in context: Context) -> Entry { Entry(date: Date(), scene: Scene()) }

  func getSnapshot(in context: Context, completion: @escaping (Entry) -> Void) {
    // The gallery and transitions: what is already held, never a dial.
    Task {
      completion(
        Entry(
          date: Date(),
          scene: await Loader.load(asks(context.family, context.displaySize), pull: false)))
    }
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<Entry>) -> Void) {
    Task {
      let scene = await Loader.load(
        asks(context.family, context.displaySize), pull: !context.isPreview)
      completion(Self.timeline(scene, dwell: dwell))
    }
  }

  static func timeline(_ scene: Scene, dwell: TimeInterval) -> Timeline<Entry> {
    let now = Date()
    var entries = [Entry(date: now, scene: scene)]
    if dwell > 0, scene.maps.count > 1 {
      // The stops take turns until the next refresh. Whose turn it is comes from the clock,
      // so a refresh carries on round the stops and does not start again at the first.
      let turns = max(1, Int(refreshEvery / dwell))
      let first = Int(now.timeIntervalSince1970 / dwell)
      entries = (0..<turns).map { turn in
        Entry(
          date: turn == 0 ? now : Date(timeIntervalSince1970: Double(first + turn) * dwell),
          scene: scene, stop: (first + turn) % scene.maps.count)
      }
    }
    return Timeline(entries: entries, policy: .after(now.addingTimeInterval(refreshEvery)))
  }
}

// MARK: - Pieces

/// A friend's cryptid, as large as fits.
struct Sigil: View {
  let art: String
  let size: CGSize
  var color = Palette.navy

  var body: some View {
    let lines = art.split(separator: "\n", omittingEmptySubsequences: false)
    let columns = max(1, lines.map(\.count).max() ?? 1)
    let font = min(
      size.width / (CGFloat(columns) * 0.62), size.height / (CGFloat(max(1, lines.count)) * 1.18))
    Text(art)
      .font(.system(size: max(4, font), weight: .semibold, design: .monospaced))
      .lineSpacing(0)
      .foregroundColor(color)
      .fixedSize()
      .frame(width: size.width, height: size.height)
  }
}

/// Large type: names, places, numbers.
struct Display: View {
  let text: String
  let size: CGFloat
  var color = Palette.ink

  var body: some View {
    Text(text)
      .font(.system(size: size, weight: .bold).width(.condensed))
      .foregroundColor(color)
      .lineLimit(1)
      .minimumScaleFactor(0.6)
  }
}

/// Small type: the line under a name.
struct Mono: View {
  let text: String
  var size: CGFloat = 11
  var color = Palette.steel

  var body: some View {
    Text(text)
      .font(.system(size: size, weight: .medium, design: .monospaced))
      .foregroundColor(color)
      .lineLimit(1)
      .minimumScaleFactor(0.7)
  }
}

/// The ring a position is drawn as, the app's marker.
struct Ring: View {
  let color: Color

  var body: some View {
    ZStack {
      Circle().fill(color.opacity(0.22))
      Circle().stroke(Palette.navy, lineWidth: 1)
      Circle().fill(color).frame(width: 14, height: 14)
      Circle().stroke(Palette.navy, lineWidth: 1.6).frame(width: 14, height: 14)
    }
    .frame(width: 30, height: 30)
  }
}

/// A map with its markers. `names` adds each friend's name by their ring.
struct MapView: View {
  let map: MapPicture
  let scene: Scene
  var names = false
  var cards = true
  let now: Date

  /// A friend on the map, with where their card and name go.
  private struct Placed {
    let id: String
    let friend: Friend
    let at: CGPoint
    let fill: Color
    var card: CGRect?
    var tag: CGRect?
  }

  /// Where every card and name goes, so that friends standing together do not cover each
  /// other: each takes the first of its places that is inside the map and off every ring, card
  /// and name placed before it (Android's `WidgetPainter.nameTag` does the same). A name
  /// with no free place is still drawn, in its first place; a card with none is left out.
  private var placed: [Placed] {
    let bounds = CGRect(origin: .zero, size: map.size)
    let ring = { (p: CGPoint) in CGRect(x: p.x - 15, y: p.y - 15, width: 30, height: 30) }
    var taken = map.pins.map { ring($0.at) }
    if let you = map.you { taken.append(ring(you)) }
    let fits = { (r: CGRect) in bounds.insetBy(dx: 2, dy: 2).contains(r) }
    let free = { (r: CGRect) in !taken.contains { $0.intersects(r) } }
    let within = { (x: CGFloat, w: CGFloat) in
      min(max(x, 3), max(3, bounds.width - 3 - w))
    }
    var out: [Placed] = []
    for pin in map.pins {
      guard let friend = scene.friend(pin.id) else { continue }
      let quiet = friend.quiet(at: now)
      var item = Placed(
        id: pin.id, friend: friend, at: pin.at,
        fill: quiet ? friend.color.opacity(0.45) : friend.color)
      let (x, y) = (pin.at.x, pin.at.y)
      if cards {
        let (w, h): (CGFloat, CGFloat) = (62, 42)
        let places = [
          CGRect(x: within(x - w / 2, w), y: y - 20 - h, width: w, height: h),
          CGRect(x: within(x - w / 2, w), y: y + 20, width: w, height: h),
          CGRect(x: within(x + 20, w), y: y - h / 2, width: w, height: h),
          CGRect(x: within(x - 20 - w, w), y: y - h / 2, width: w, height: h),
        ]
        if let card = places.first(where: { fits($0) && free($0) }) {
          item.card = card
          taken.append(card)
        }
      }
      if names {
        let font = UIFont.systemFont(ofSize: 13, weight: .bold)
        let text = (friend.name as NSString).size(withAttributes: [.font: font]).width
        let (w, h) = (min(110, ceil(text) + 12), CGFloat(20))
        let under = item.card.map { $0.minY > y ? $0.maxY + 3 : y + 18 } ?? y + 18
        let over = item.card.map { $0.minY < y ? $0.minY - 3 - h : y - 18 - h } ?? y - 18 - h
        let places = [
          CGRect(x: within(x - w / 2, w), y: under, width: w, height: h),
          CGRect(x: within(x + 19, w), y: y - h / 2, width: w, height: h),
          CGRect(x: within(x - 19 - w, w), y: y - h / 2, width: w, height: h),
          CGRect(x: within(x - w / 2, w), y: over, width: w, height: h),
        ]
        if let tag = places.first(where: { fits($0) && free($0) }) ?? places.first(where: fits) {
          item.tag = tag
          taken.append(tag)
        }
      }
      out.append(item)
    }
    return out
  }

  var body: some View {
    let placed = placed
    ZStack(alignment: .topLeading) {
      if let image = map.image {
        Image(uiImage: image).resizable().frame(width: map.size.width, height: map.size.height)
      }
      if let you = map.you {
        Ring(color: Palette.fern).position(you)
      }
      // Rings first, so that no card or name is under somebody else's ring.
      ForEach(placed, id: \.id) { pin in
        Ring(color: pin.fill).position(pin.at)
      }
      ForEach(placed, id: \.id) { pin in
        if let card = pin.card {
          Sigil(art: pin.friend.sigil, size: CGSize(width: card.width - 8, height: card.height - 8))
            .frame(width: card.width, height: card.height)
            .background(RoundedRectangle(cornerRadius: 9).fill(pin.fill))
            .overlay(
              RoundedRectangle(cornerRadius: 9).stroke(
                Palette.navy, style: StrokeStyle(lineWidth: 1.5, dash: [4, 3])
              ).opacity(pin.friend.parked ? 1 : 0)
            )
            .position(x: card.midX, y: card.midY)
        }
        if let tag = pin.tag {
          Display(text: pin.friend.name, size: 13, color: Palette.navy)
            .padding(.horizontal, 6)
            .frame(width: tag.width, height: tag.height)
            .background(RoundedRectangle(cornerRadius: 6).fill(pin.fill))
            .position(x: tag.midX, y: tag.midY)
        }
      }
    }
    .frame(width: map.size.width, height: map.size.height)
    .clipped()
  }
}

struct Note: View {
  let text: String
  let tone: Tone

  var body: some View {
    Mono(text: text, size: 12, color: tone.steel)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

extension View {
  /// A widget's own background, edge to edge.
  func widgetBackground(_ color: Color) -> some View {
    containerBackground(color, for: .widget)
  }
}

/// Where a tap on a widget opens the app (`src/app/+native-intent.tsx`): on whoever the widget
/// was showing. One friend opens their view, several (a stop on the friends map) are put on
/// screen together, and nobody (the ground) is the map at home. A link names friends and never
/// a place: the app knows where they are, and WidgetKit keeps a widget's views on disk.
enum Open {
  static func friends(_ ids: [String]) -> URL {
    var link = URLComponents()
    link.scheme = "streetcryptid"
    link.host = "widget"
    if !ids.isEmpty { link.queryItems = [URLQueryItem(name: "friends", value: ids.joined(separator: ","))] }
    return link.url ?? URL(string: "streetcryptid://widget")!
  }
}

private func distance(_ metres: Double) -> String {
  metres < 950
    ? "\(Int((metres / 10).rounded()) * 10) m away"
    : String(format: metres < 20_000 ? "%.1f km away" : "%.0f km away", metres / 1000)
}

// MARK: - Ground: where we are, and how much of it we have walked

struct GroundView: View {
  @Environment(\.widgetFamily) private var family
  @Environment(\.colorScheme) private var scheme
  let entry: Entry

  static func asks(_ family: WidgetFamily, _ size: CGSize, dark: Bool) -> [WidgetAsk] {
    switch family {
    case .systemSmall:
      return [Loader.ask("ground", CGSize(width: size.width, height: size.height * 0.67), dark: dark)]
    case .systemMedium:
      return [Loader.ask("ground", CGSize(width: size.height, height: size.height), dark: dark)]
    default:
      // The Lock Screen draws no map: asked for no picture, the core still counts the hexes.
      return [Loader.ask("ground", .zero, dark: true)]
    }
  }

  var body: some View {
    let tone = entry.scene.tone(scheme == .dark)
    let ink = tone.ink
    let map = entry.scene.maps.first
    Group {
      switch family {
      case .accessoryCircular:
        Gauge(value: Double(map?.exploredPct ?? 0), in: 0...100) {
          Image(systemName: "hexagon")
        } currentValueLabel: {
          Text("\(map?.exploredPct ?? 0)")
        }
        .gaugeStyle(.accessoryCircularCapacity)
      case .accessoryInline:
        let near = entry.scene.friends.filter { ($0.distanceM ?? .infinity) < 1500 }.count
        Text(near == 0 ? (entry.scene.ownPlace ?? "streetCryptid") : "\(near) nearby")
      case .systemMedium:
        if let map {
          HStack(spacing: 0) {
            MapView(map: map, scene: entry.scene, names: true, cards: false, now: entry.date)
            VStack(alignment: .leading, spacing: 0) {
              Display(text: entry.scene.ownPlace ?? "Here", size: 18, color: ink)
              Mono(text: "\(map.exploredPct)% explored", color: tone.steel)
              Spacer(minLength: 6)
              WeekBars(week: entry.scene.week, tone: tone)
              Spacer(minLength: 6)
              Display(
                text: "\(entry.scene.week.reduce(0, +)) new this week", size: 16, color: ink)
            }
            .padding(.horizontal, 14).padding(.vertical, 13)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
          }
        } else {
          Note(text: entry.scene.note ?? "Waiting for location", tone: tone)
        }
      default:
        if let map {
          VStack(spacing: 0) {
            MapView(map: map, scene: entry.scene, names: true, cards: false, now: entry.date)
            VStack(spacing: 7) {
              HStack {
                Display(text: entry.scene.ownPlace ?? "Here", size: 18, color: ink)
                Spacer(minLength: 4)
                Display(text: "\(map.exploredPct)%", size: 18, color: ink).fixedSize()
              }
              Segments(percent: map.exploredPct, off: tone.seg)
            }
            .padding(.horizontal, 14)
            .frame(maxHeight: .infinity)
            .background(tone.panel)
          }
        } else {
          Note(text: entry.scene.note ?? "Waiting for location", tone: tone)
        }
      }
    }
    .widgetBackground(tone.ground)
    .widgetURL(Open.friends([]))
  }
}

struct Segments: View {
  let percent: Int
  let off: Color

  var body: some View {
    HStack(spacing: 2) {
      ForEach(0..<16, id: \.self) { index in
        RoundedRectangle(cornerRadius: 1.5)
          .fill(index < Int((Double(percent) * 16 / 100).rounded()) ? Palette.fern : off)
          .frame(height: 6)
      }
    }
  }
}

struct WeekBars: View {
  let week: [Int]
  let tone: Tone

  var body: some View {
    let days = Array("MTWTFSS")
    let most = max(1, week.max() ?? 1)
    HStack(alignment: .bottom, spacing: 5) {
      ForEach(0..<7, id: \.self) { day in
        let count = day < week.count ? week[day] : 0
        VStack(spacing: 2) {
          RoundedRectangle(cornerRadius: 1.5)
            .fill(count > 0 ? Palette.fern : (tone.seg))
            .frame(width: 11, height: max(3, 44 * CGFloat(count) / CGFloat(most)))
          Mono(text: String(days[day]), size: 10, color: tone.steel)
        }
      }
    }
    .frame(height: 60, alignment: .bottom)
  }
}

struct GroundWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(
      kind: "sc.ground",
      provider: Provider(asks: { GroundView.asks($0, $1, dark: Appearance.isDark) })
    ) { GroundView(entry: $0) }
    .configurationDisplayName("Your map")
    .description("See where you’ve been!")
    .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryInline])
    .contentMarginsDisabled()
  }
}

/// A picture is drawn once, for the appearance the phone has when it is asked for.
enum Appearance {
  static var isDark: Bool { UITraitCollection.current.userInterfaceStyle == .dark }
}

// MARK: - Friends: who, and where by name

struct FriendsView: View {
  @Environment(\.colorScheme) private var scheme
  let entry: Entry

  var body: some View {
    let tone = entry.scene.tone(scheme == .dark)
    let friends = Chosen.row(entry.picked, among: entry.scene.friends, roster: WidgetRoster.load())
    Group {
      // A widget that cannot read yet says so, whoever it was set to show.
      if entry.scene.note == nil, !friends.isEmpty {
        VStack(spacing: 0) {
          HStack(alignment: .top, spacing: 11) {
            ForEach(friends.prefix(3)) { friend in
              let quiet = friend.quiet(at: entry.date)
              // Each friend opens their own view; the space around them, all three.
              Link(destination: Open.friends([friend.id])) {
              VStack(alignment: .leading, spacing: 6) {
                Sigil(art: friend.sigil, size: CGSize(width: 78, height: 54))
                  .frame(maxWidth: .infinity)
                  .frame(height: 72)
                  .background(
                    RoundedRectangle(cornerRadius: 14)
                      .fill(quiet ? friend.color.opacity(0.4) : friend.color)
                  )
                  .overlay(
                    RoundedRectangle(cornerRadius: 14).stroke(
                      tone.line,
                      style: StrokeStyle(lineWidth: 2, dash: [5, 4])
                    ).opacity(friend.parked ? 1 : 0))
                VStack(alignment: .leading, spacing: 1) {
                  Display(text: friend.name, size: 16, color: tone.ink)
                  Mono(
                    text: friend.place ?? "Somewhere",
                    color: tone.steel)
                }
              }
              }
              .frame(maxWidth: .infinity)
            }
            // Three places, whoever fills them: one friend is not stretched across the widget.
            ForEach(0..<max(0, 3 - friends.count), id: \.self) { _ in
              Color.clear.frame(maxWidth: .infinity)
            }
          }
          .padding(14)
        }
      } else {
        Note(text: entry.scene.note ?? "No friends to show", tone: tone)
      }
    }
    .widgetBackground(tone.panel)
    .widgetURL(Open.friends(friends.map(\.id)))
  }
}

/// Which friends the row shows. Names from the roster, never a position.
struct ChooseFriends: WidgetConfigurationIntent {
  static var title: LocalizedStringResource = "Friends"

  /// Up to three, in the order chosen. Nobody chosen is the three heard from last.
  @Parameter(title: "Friends", size: 3) var friends: [FriendChoice]?
}

struct ChosenFriendsProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> Entry { Entry(date: Date(), scene: Scene()) }

  func snapshot(for intent: ChooseFriends, in context: Context) async -> Entry {
    Entry(date: Date(), scene: await Loader.load([], pull: false), picked: picked(intent))
  }

  func timeline(for intent: ChooseFriends, in context: Context) async -> Timeline<Entry> {
    let now = Date()
    let scene = await Loader.load([], pull: !context.isPreview)
    return Timeline(
      entries: [Entry(date: now, scene: scene, picked: picked(intent))],
      policy: .after(now.addingTimeInterval(15 * 60)))
  }

  private func picked(_ intent: ChooseFriends) -> [String] { (intent.friends ?? []).map(\.id) }
}

struct FriendsWidget: Widget {
  var body: some WidgetConfiguration {
    // No map: the core names where each friend is without drawing anything.
    AppIntentConfiguration(
      kind: "sc.friends", intent: ChooseFriends.self, provider: ChosenFriendsProvider()
    ) { FriendsView(entry: $0) }
    .configurationDisplayName("Friends")
    .description("Pick three friends! See what they’re doing")
    .supportedFamilies([.systemMedium])
    .contentMarginsDisabled()
  }
}

// MARK: - Friends map: the places your friends are, one stop at a time

struct FriendsMapView: View {
  @Environment(\.widgetFamily) private var family
  let entry: Entry
  let dark: Bool

  /// The large size lists who is at the stop, over the bottom of the map: as tall as the stop
  /// has friends, so one friend is one line and not an empty panel.
  static let list = (base: CGFloat(22), row: CGFloat(34), rows: 3)

  static func asks(_ family: WidgetFamily, _ size: CGSize, dark: Bool) -> [WidgetAsk] {
    [
      Loader.ask(
        "stops", size, dark: dark, stops: 3, list: family == .systemLarge ? list : nil)
    ]
  }

  var body: some View {
    let maps = entry.scene.maps
    let tone = entry.scene.tone(dark)
    Group {
      if maps.isEmpty {
        Note(text: entry.scene.note ?? "No friends to show", tone: tone)
      } else {
        let map = maps[min(entry.stop, maps.count - 1)]
        VStack(spacing: 0) {
          ZStack(alignment: .topLeading) {
            MapView(
              map: map, scene: entry.scene, names: true,
              // The small size has room for the place and the rings, not a card each.
              cards: family != .systemSmall, now: entry.date)
            Mono(
              text: map.place ?? "Somewhere", size: 11,
              color: Palette.ink
            )
            .padding(.horizontal, 8)
            .frame(height: 22)
            .background(Capsule().fill(Color.white))
            .padding(8)
          }
          .frame(width: map.size.width, height: map.size.height)
        }
        .overlay(alignment: .bottom) {
          if family == .systemLarge {
            let rows = min(map.pins.count, Self.list.rows)
            VStack(spacing: 0) {
              ForEach(map.pins.prefix(Self.list.rows), id: \.id) { pin in
                if let friend = entry.scene.friend(pin.id) {
                  Link(destination: Open.friends([friend.id])) {
                  HStack(spacing: 9) {
                    Circle().fill(friend.color).frame(width: 12, height: 12)
                    Display(
                      text: friend.name, size: 18, color: tone.ink)
                    Spacer(minLength: 4)
                    Mono(
                      text: friend.place ?? "Somewhere", size: 11.5,
                      color: tone.steel)
                  }
                  .frame(height: Self.list.row)
                  }
                }
              }
            }
            .padding(.horizontal, 14)
            .frame(height: Self.list.row * CGFloat(rows) + 8)
            .background(
              RoundedRectangle(cornerRadius: 16).fill(tone.panel)
            )
            .padding(.horizontal, 8)
            .padding(.bottom, 8)
          }
        }
      }
    }
    .widgetBackground(tone.panel)
    // The stop on show: one friend opens their view, a group is put on the map together.
    .widgetURL(
      Open.friends(maps.isEmpty ? [] : maps[min(entry.stop, maps.count - 1)].pins.map(\.id)))
  }
}

struct FriendsMapWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(
      kind: "sc.friends-map",
      provider: Provider(
        asks: { FriendsMapView.asks($0, $1, dark: Appearance.isDark) }, dwell: 5 * 60)
    ) { FriendsMapView(entry: $0, dark: Appearance.isDark) }
    .configurationDisplayName("Friends map")
    .description("Shows you your friends in the world")
    .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    .contentMarginsDisabled()
  }
}

// MARK: - One friend, on a map

struct FriendMapView: View {
  @Environment(\.widgetFamily) private var family
  let entry: Entry
  let dark: Bool

  static func asks(
    _ family: WidgetFamily, _ size: CGSize, friend: String?, dark: Bool
  ) -> [WidgetAsk] {
    let map: CGSize
    switch family {
    case .systemSmall: map = CGSize(width: size.width, height: size.height * 0.645)
    case .systemMedium: map = CGSize(width: size.width * 0.56, height: size.height)
    default: map = CGSize(width: size.width, height: size.height * 0.74)
    }
    return [Loader.ask("friend", map, dark: dark, friend: friend)]
  }

  var body: some View {
    let map = entry.scene.maps.first
    let friend = map?.pins.first.flatMap { entry.scene.friend($0.id) }
    let tone = entry.scene.tone(dark)
    let ink = tone.ink
    let steel = tone.steel
    // A friend's colour is chosen to read on the dark panel, not on white.
    let title = dark ? friend?.color ?? ink : ink
    Group {
      if let map, let friend {
        let picture = MapView(map: map, scene: entry.scene, now: entry.date)
        let away = friend.distanceM.map(distance) ?? ""
        switch family {
        case .systemMedium:
          HStack(spacing: 0) {
            picture
            VStack(alignment: .leading, spacing: 5) {
              Display(text: friend.name, size: 22, color: title)
              Display(text: friend.place ?? "Somewhere", size: 17, color: ink)
              Spacer(minLength: 0)
              Mono(text: away, color: steel)
            }
            .padding(.horizontal, 14).padding(.vertical, 15)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
          }
        case .systemLarge:
          VStack(spacing: 0) {
            picture
            HStack(alignment: .bottom) {
              VStack(alignment: .leading, spacing: 6) {
                Display(text: friend.name, size: 26, color: title)
                Display(text: friend.place ?? "Somewhere", size: 19, color: ink)
              }
              Spacer(minLength: 4)
              Mono(text: away, size: 12, color: steel)
            }
            .padding(.horizontal, 16)
            .frame(maxHeight: .infinity)
          }
        default:
          VStack(alignment: .leading, spacing: 0) {
            picture
            VStack(alignment: .leading, spacing: 2) {
              Display(text: friend.name, size: 18, color: ink)
              Mono(text: friend.place ?? "Somewhere", color: steel)
            }
            .padding(.horizontal, 14)
            .frame(maxHeight: .infinity)
          }
        }
      } else {
        // A friend can be chosen before anything has come from them.
        Note(
          text: entry.scene.note
            ?? (entry.scene.friends.isEmpty ? "No friends to show" : "Waiting for location"),
          tone: tone)
      }
    }
    .widgetBackground(tone.panel)
    .widgetURL(Open.friends([friend?.id ?? entry.chosen].compactMap { $0 }))
  }
}

/// A friend to choose for the one-friend widget: a name from the roster, never a position.
struct FriendChoice: AppEntity {
  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Friend"
  static var defaultQuery = FriendChoices()
  let id: String
  let name: String
  var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

struct FriendChoices: EntityQuery {
  private func all() -> [FriendChoice] {
    WidgetRoster.load()
      .map { FriendChoice(id: $0.key, name: $0.value.name) }
      .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
  }

  func entities(for identifiers: [String]) async throws -> [FriendChoice] {
    all().filter { identifiers.contains($0.id) }
  }

  func suggestedEntities() async throws -> [FriendChoice] { all() }
}

struct ChooseFriend: WidgetConfigurationIntent {
  static var title: LocalizedStringResource = "Friend"

  /// Nobody chosen is whoever was heard from last. Shared by the tile and the map.
  @Parameter(title: "Friend") var friend: FriendChoice?
}

struct ChosenFriendProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> Entry { Entry(date: Date(), scene: Scene()) }

  func snapshot(for intent: ChooseFriend, in context: Context) async -> Entry {
    Entry(date: Date(), scene: await scene(intent, context, pull: false))
  }

  func timeline(for intent: ChooseFriend, in context: Context) async -> Timeline<Entry> {
    Provider.timeline(await scene(intent, context, pull: !context.isPreview), dwell: 0)
  }

  private func scene(_ intent: ChooseFriend, _ context: Context, pull: Bool) async -> Scene {
    await Loader.load(
      FriendMapView.asks(
        context.family, context.displaySize, friend: intent.friend?.id,
        dark: Appearance.isDark),
      pull: pull)
  }
}

struct FriendMapWidget: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(
      kind: "sc.friend-map", intent: ChooseFriend.self, provider: ChosenFriendProvider()
    ) { FriendMapView(entry: $0, dark: Appearance.isDark) }
    .configurationDisplayName("Friend map")
    .description("Pick one friend and see where they are")
    .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    .contentMarginsDisabled()
  }
}

// MARK: - Chosen friends

/// Who a widget set to particular friends shows. A chosen friend we hold no position for is
/// still the one shown, by name and with no place: a widget never shows someone else in
/// their stead. A choice that is no longer a friend at all is dropped.
enum Chosen {
  static func friend(
    _ id: String, among friends: [Friend], roster: [String: WidgetRoster.Friend]
  ) -> Friend? {
    if let located = friends.first(where: { $0.id == id }) { return located }
    guard let known = roster[id] else { return nil }
    return Friend(
      id: id,
      name: known.name.isEmpty ? String(id.prefix(6)) : known.name,
      sigil: known.sigil ?? "",
      color: (known.color ?? "").isEmpty ? Palette.fern : Color(hex: known.color ?? ""),
      place: "Waiting for location",
      sealed: .distantPast,
      parked: false,
      distanceM: nil)
  }

  /// One friend: the chosen one, else whoever was heard from last.
  static func one(
    _ id: String?, among friends: [Friend], roster: [String: WidgetRoster.Friend]
  ) -> Friend? {
    id.flatMap { friend($0, among: friends, roster: roster) } ?? friends.first
  }

  /// A row of up to three: the chosen ones in order, else the three heard from last.
  static func row(
    _ ids: [String], among friends: [Friend], roster: [String: WidgetRoster.Friend]
  ) -> [Friend] {
    let chosen = ids.compactMap { friend($0, among: friends, roster: roster) }
    return Array((chosen.isEmpty ? friends : chosen).prefix(3))
  }
}

// MARK: - One friend, as a tile in their colour

struct FriendTileView: View {
  @Environment(\.widgetFamily) private var family
  let entry: Entry

  var body: some View {
    let friends = entry.scene.friends
    let shown = Chosen.one(entry.chosen, among: friends, roster: WidgetRoster.load())
    Group {
      if let first = shown {
        switch family {
        case .accessoryRectangular:
          HStack(spacing: 8) {
            Sigil(art: first.sigil, size: CGSize(width: 52, height: 44), color: .primary)
            VStack(alignment: .leading, spacing: 1) {
              Text(first.name).font(.system(size: 15, weight: .bold).width(.condensed))
              Text(first.place ?? "Somewhere")
                .font(.system(size: 12, weight: .medium, design: .monospaced))
            }
            .lineLimit(1)
            Spacer(minLength: 0)
          }
        case .accessoryCircular:
          ZStack {
            AccessoryWidgetBackground()
            Sigil(art: first.sigil, size: CGSize(width: 42, height: 36), color: .primary)
          }
        default:
          VStack(alignment: .leading, spacing: 0) {
            Sigil(art: first.sigil, size: CGSize(width: 126, height: 74))
              .frame(maxWidth: .infinity, maxHeight: .infinity)
            Display(text: first.name, size: 20, color: Palette.navy)
            Mono(text: first.place ?? "Somewhere", color: Palette.navy)
          }
          .padding(14)
        }
      } else {
        // Always on the light panel: a tile with a friend is their colour, whatever the hour.
        Note(text: entry.scene.note ?? "No friends to show", tone: entry.scene.tone(false))
      }
    }
    .widgetBackground(shown?.color ?? entry.scene.tone(false).panel)
    .widgetURL(Open.friends([shown?.id].compactMap { $0 }))
  }
}

struct ChosenTileProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> Entry { Entry(date: Date(), scene: Scene()) }

  func snapshot(for intent: ChooseFriend, in context: Context) async -> Entry {
    Entry(date: Date(), scene: await Loader.load([], pull: false), chosen: intent.friend?.id)
  }

  func timeline(for intent: ChooseFriend, in context: Context) async -> Timeline<Entry> {
    let now = Date()
    let scene = await Loader.load([], pull: !context.isPreview)
    return Timeline(
      entries: [Entry(date: now, scene: scene, chosen: intent.friend?.id)],
      policy: .after(now.addingTimeInterval(15 * 60)))
  }
}

struct FriendTileWidget: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(
      kind: "sc.friend", intent: ChooseFriend.self, provider: ChosenTileProvider()
    ) { FriendTileView(entry: $0) }
    .configurationDisplayName("Friend")
    .description("Pick one friend and see where they are")
    .supportedFamilies([.systemSmall, .accessoryRectangular, .accessoryCircular])
    .contentMarginsDisabled()
  }
}

@main
struct StreetCryptidWidgets: WidgetBundle {
  var body: some Widget {
    GroundWidget()
    FriendsWidget()
    FriendTileWidget()
    FriendsMapWidget()
    FriendMapWidget()
  }
}
