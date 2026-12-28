import AppIntents
import SwiftUI
import WidgetKit

/// The app's widgets: the third process of the app, and the second that receives.
///
/// Every widget here is one call into the Rust core (`widgetScene`, `widget_scene.rs`): pull
/// friends' newest envelopes, open them against the sessions in the App Group with the app's
/// own receive, name where each friend is, and draw the maps. This file lays those pictures
/// out and draws text and markers over them. The Android widgets make the same call and get
/// the same pictures.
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
  let image: UIImage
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
  /// Shown in place of content: the app has not run yet, or there is nobody to show.
  var note: String?

  func friend(_ id: String) -> Friend? { friends.first { $0.id == id } }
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
}

extension Color {
  init(hex: String) {
    var value: UInt64 = 0
    Scanner(string: hex.trimmingCharacters(in: CharacterSet(charactersIn: "#")))
      .scanHexInt64(&value)
    self.init(
      red: Double((value >> 16) & 0xff) / 255, green: Double((value >> 8) & 0xff) / 255,
      blue: Double(value & 0xff) / 255)
  }
}

// MARK: - Loading

enum Loader {
  private static let pullBudgetMs: UInt64 = 12_000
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

  static func load(_ asks: [WidgetAsk], pull: Bool) async -> Scene {
    let (seed, status) = WakeShared.identity()
    guard let seed, let root = WakeShared.movedStateRoot, let data = WidgetRoster.file,
      let cache = WidgetRoster.tileCache
    else {
      // Before the first unlock, or before the app has run since the state moved to the group.
      NSLog("[sc-widget] not_ready keychain=\(status) state=\(WakeShared.movedStateRoot != nil)")
      return Scene(note: "Open streetCryptid")
    }
    let scene = await widgetScene(
      stateRoot: root.path, identitySeed: seed, dataPath: data.path, cacheDir: cache.path,
      pull: pull, budgetMs: pullBudgetMs, asks: asks)
    let read = scene.read
    NSLog(
      "[sc-widget] \(read.outcome) friends=\(scene.friends.count) opened=\(read.opened) "
        + "answered=\(read.answered)/\(read.namespaces) maps=\(scene.maps.count) "
        + "streets=\(scene.maps.filter(\.streets).count) ms=\(read.totalMs)+\(scene.totalMs)")
    guard read.outcome != "not_ready" else { return Scene(note: "Open streetCryptid") }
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
      maps: scene.maps.compactMap(picture),
      week: scene.week.map(Int.init),
      note: nil)
  }

  private static func picture(_ map: WidgetMap) -> MapPicture? {
    let (width, height) = (Int(map.width), Int(map.height))
    guard map.rgba.count == width * height * 4,
      let provider = CGDataProvider(data: map.rgba as CFData),
      let image = CGImage(
        width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32,
        bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
        provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
    else { return nil }
    let point = { (x: Float, y: Float) in
      CGPoint(x: CGFloat(x) / mapScale, y: CGFloat(y) / mapScale)
    }
    return MapPicture(
      image: UIImage(cgImage: image, scale: mapScale, orientation: .up),
      size: CGSize(width: CGFloat(width) / mapScale, height: CGFloat(height) / mapScale),
      place: map.place,
      pins: map.pins.map { (id: $0.endpoint, at: point($0.x, $0.y)) },
      you: map.you.flatMap { $0.count == 2 ? point($0[0], $0[1]) : nil },
      exploredPct: Int(map.exploredPct))
  }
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

  var body: some View {
    ZStack(alignment: .topLeading) {
      Image(uiImage: map.image).resizable().frame(width: map.size.width, height: map.size.height)
      if let you = map.you {
        Ring(color: Palette.fern).position(you)
      }
      ForEach(map.pins, id: \.id) { pin in
        if let friend = scene.friend(pin.id) {
          let quiet = friend.quiet(at: now)
          let fill = quiet ? friend.color.opacity(0.45) : friend.color
          Ring(color: fill).position(pin.at)
          if cards {
            Sigil(art: friend.sigil, size: CGSize(width: 54, height: 34))
              .frame(width: 62, height: 42)
              .background(RoundedRectangle(cornerRadius: 9).fill(fill))
              .overlay(
                RoundedRectangle(cornerRadius: 9).stroke(
                  Palette.navy, style: StrokeStyle(lineWidth: 1.5, dash: [4, 3])
                ).opacity(friend.parked ? 1 : 0)
              )
              .position(
                x: min(max(pin.at.x + 16, 33), map.size.width - 33),
                y: max(pin.at.y - 40, 23))
          }
          if names {
            // Under the ring, or over it at the foot of the map; never off an edge.
            let below = pin.at.y + 24 <= map.size.height - 13
            Display(text: friend.name, size: 13, color: Palette.navy)
              .lineLimit(1)
              .padding(.horizontal, 6)
              .frame(height: 20)
              .frame(maxWidth: 110)
              .fixedSize()
              .background(RoundedRectangle(cornerRadius: 6).fill(fill))
              .position(
                x: min(max(pin.at.x, 44), map.size.width - 44),
                y: below ? pin.at.y + 24 : pin.at.y - 24)
          }
        }
      }
    }
    .frame(width: map.size.width, height: map.size.height)
    .clipped()
  }
}

struct Note: View {
  let text: String
  var dark = false

  var body: some View {
    Mono(text: text, size: 12, color: dark ? Palette.darkSteel : Palette.steel)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

extension View {
  /// A widget's own background, edge to edge.
  func widgetBackground(_ color: Color) -> some View {
    containerBackground(color, for: .widget)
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
      // The Lock Screen draws no map; the smallest picture still counts the hexes.
      return [Loader.ask("ground", CGSize(width: 158, height: 106), dark: true)]
    }
  }

  var body: some View {
    let dark = scheme == .dark
    let ink = dark ? Palette.darkInk : Palette.ink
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
              Mono(text: "\(map.exploredPct)% explored", color: dark ? Palette.darkSteel : Palette.steel)
              Spacer(minLength: 6)
              WeekBars(week: entry.scene.week, dark: dark)
              Spacer(minLength: 6)
              Display(
                text: "\(entry.scene.week.reduce(0, +)) new this week", size: 16, color: ink)
            }
            .padding(.horizontal, 14).padding(.vertical, 13)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
          }
        } else {
          Note(text: entry.scene.note ?? "Waiting for location", dark: dark)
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
              Segments(percent: map.exploredPct, off: dark ? Color(hex: "#1F3A4F") : Palette.seg)
            }
            .padding(.horizontal, 14)
            .frame(maxHeight: .infinity)
            .background(dark ? Palette.darkPanel : Palette.panel)
          }
        } else {
          Note(text: entry.scene.note ?? "Waiting for location", dark: dark)
        }
      }
    }
    .widgetBackground(dark ? Palette.darkGround : Palette.ground)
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
  let dark: Bool

  var body: some View {
    let days = Array("MTWTFSS")
    let most = max(1, week.max() ?? 1)
    HStack(alignment: .bottom, spacing: 5) {
      ForEach(0..<7, id: \.self) { day in
        let count = day < week.count ? week[day] : 0
        VStack(spacing: 2) {
          RoundedRectangle(cornerRadius: 1.5)
            .fill(count > 0 ? Palette.fern : (dark ? Color(hex: "#1F3A4F") : Palette.seg))
            .frame(width: 11, height: max(3, 44 * CGFloat(count) / CGFloat(most)))
          Mono(text: String(days[day]), size: 10, color: dark ? Palette.darkSteel : Palette.steel)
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
    .description("See how much you’ve explored.")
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
    let dark = scheme == .dark
    let friends = Chosen.row(entry.picked, among: entry.scene.friends, roster: WidgetRoster.load())
    Group {
      // A widget that cannot read yet says so, whoever it was set to show.
      if entry.scene.note == nil, !friends.isEmpty {
        VStack(spacing: 0) {
          HStack(alignment: .top, spacing: 11) {
            ForEach(friends.prefix(3)) { friend in
              let quiet = friend.quiet(at: entry.date)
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
                      dark ? Palette.darkInk : Palette.navy,
                      style: StrokeStyle(lineWidth: 2, dash: [5, 4])
                    ).opacity(friend.parked ? 1 : 0))
                VStack(alignment: .leading, spacing: 1) {
                  Display(text: friend.name, size: 16, color: dark ? Palette.darkInk : Palette.ink)
                  Mono(
                    text: friend.place ?? "Somewhere",
                    color: dark ? Palette.darkSteel : Palette.steel)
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
        Note(text: entry.scene.note ?? "No friends to show", dark: dark)
      }
    }
    .widgetBackground(dark ? Palette.darkPanel : Palette.panel)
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
    .description("See where your friends are.")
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
    Group {
      if maps.isEmpty {
        Note(text: entry.scene.note ?? "No friends to show", dark: dark)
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
                  HStack(spacing: 9) {
                    Circle().fill(friend.color).frame(width: 12, height: 12)
                    Display(
                      text: friend.name, size: 18, color: dark ? Palette.darkInk : Palette.ink)
                    Spacer(minLength: 4)
                    Mono(
                      text: friend.place ?? "Somewhere", size: 11.5,
                      color: dark ? Palette.darkSteel : Palette.steel)
                  }
                  .frame(height: Self.list.row)
                }
              }
            }
            .padding(.horizontal, 14)
            .frame(height: Self.list.row * CGFloat(rows) + 8)
            .background(
              RoundedRectangle(cornerRadius: 16).fill(dark ? Palette.darkPanel : Palette.panel)
            )
            .padding(.horizontal, 8)
            .padding(.bottom, 8)
          }
        }
      }
    }
    .widgetBackground(dark ? Palette.darkPanel : Palette.panel)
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
    .description("Cycles through everywhere your friends are.")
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
    let ink = dark ? Palette.darkInk : Palette.ink
    let steel = dark ? Palette.darkSteel : Palette.steel
    // A friend's colour is chosen to read on the dark panel, not on white.
    let title = dark ? friend?.color ?? ink : ink
    let _ = AppMapSpike.mark("view_body", "friend-map family=\(family) dark=\(dark)")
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
          dark: dark)
      }
    }
    .widgetBackground(dark ? Palette.darkPanel : Palette.panel)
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
    let dark = Appearance.isDark
    let tag = "friend-map family=\(context.family) pull=\(pull) dark=\(dark)"
    AppMapSpike.mark("start", tag)
    let scene = await Loader.load(
      FriendMapView.asks(
        context.family, context.displaySize, friend: intent.friend?.id, dark: dark),
      pull: pull)
    AppMapSpike.mark("after_load", tag)
    guard AppMapSpike.enabled, context.family == .systemMedium else { return scene }
    return AppMapSpike.apply(scene, dark: dark, tag: tag)
  }
}

// MARK: - SPIKE: the app's own map raster in the widget (branch spike/widget-app-render)

/// A measurement, not the product. The medium one-friend map shows a picture drawn by the
/// app's own region raster (bare Hermes + RN Skia on CPU, `spike/AppMapRenderer.mm`) from
/// FIXED inputs (Seattle, 338x158 pt at 3x), in place of the map the Rust core drew, and
/// logs what the process weighs at each step.
enum AppMapSpike {
  /// Off is the old path: the Rust-drawn map, with the same `start` / `after_load` marks.
  static let enabled = true
  /// Renders per pass: more than one shows whether a later render grows the process.
  static let rounds = 2
  private static var passes = 0

  private static func mb(_ bytes: UInt64) -> String {
    String(format: "%.2f", Double(bytes) / 1_048_576)
  }

  static func mark(_ stage: String, _ tag: String, footprint: UInt64? = nil) {
    NSLog(
      "[sc-widget] spike \(stage) pid=\(getpid()) footprint_mb=\(mb(footprint ?? SCAppMapRenderer.footprint())) "
        + "peak_mb=\(mb(SCAppMapRenderer.footprintPeak())) \(tag)")
  }

  static func apply(_ scene: Scene, dark: Bool, tag: String) -> Scene {
    passes += 1
    guard let dir = Bundle.main.resourcePath else { return scene }
    var picture: SCAppMapPicture?
    for round in 1...rounds {
      // The renderer's result is autoreleased; without a pool each round's pixels would
      // stay until the timeline call returns.
      let drawn: SCAppMapPicture? = autoreleasepool {
        SCAppMapRenderer.render(from: dir, dark: dark)
      }
      guard let drawn else {
        NSLog("[sc-widget] spike render_failed \(tag)")
        return scene
      }
      picture = nil
      let which = "pass=\(passes) round=\(round) reused=\(drawn.engineReused) \(tag)"
      mark("after_engine", which, footprint: drawn.footprintAfterInit)
      mark("after_render", which, footprint: drawn.footprintAfterRender)
      NSLog(
        "[sc-widget] spike timing \(drawn.width)x\(drawn.height) "
          + "engine_ms=\(String(format: "%.1f", drawn.engineInitMs)) "
          + "render_ms=\(String(format: "%.1f", drawn.renderMs)) \(which)")
      picture = drawn
    }
    guard let picture, let old = scene.maps.first,
      let provider = CGDataProvider(data: picture.rgba as CFData),
      let whole = CGImage(
        width: picture.width, height: picture.height, bitsPerComponent: 8, bitsPerPixel: 32,
        bytesPerRow: picture.width * 4, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
        provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
    else {
      mark("no_map_slot", tag)
      return scene
    }
    // The fixed picture is the whole medium widget; the slot is 56% of it. Crop, don't squash.
    let slot = old.size.width / old.size.height
    let width = min(CGFloat(picture.width), CGFloat(picture.height) * slot)
    let crop = CGRect(
      x: (CGFloat(picture.width) - width) / 2, y: 0, width: width, height: CGFloat(picture.height))
    let image = whole.cropping(to: crop.integral) ?? whole
    var shown = scene
    shown.maps[0] = MapPicture(
      image: UIImage(cgImage: image, scale: 3, orientation: .up), size: old.size,
      place: old.place, pins: old.pins, you: old.you, exploredPct: old.exploredPct)
    mark("after_image", tag)
    return shown
  }
}

struct FriendMapWidget: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(
      kind: "sc.friend-map", intent: ChooseFriend.self, provider: ChosenFriendProvider()
    ) { FriendMapView(entry: $0, dark: Appearance.isDark) }
    .configurationDisplayName("Friend map")
    .description("One friend on the map.")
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
        Note(text: entry.scene.note ?? "No friends to show")
      }
    }
    .widgetBackground(shown?.color ?? Palette.panel)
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
    .description("See where one friend is.")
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
