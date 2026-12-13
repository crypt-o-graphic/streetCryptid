import CoreBluetooth
import ExpoModulesCore

// Setting a repeater board up over Bluetooth LE (`rust/src/repeater_setup.rs`).
//
// Plain CoreBluetooth finds the board (a scan for its setup service) and carries the bytes. Not
// AccessorySetupKit: declaring it in Info.plist restricts CoreBluetooth app-wide on iOS 18+ (no
// CBPeripheralManager, scans see only picker-paired accessories), which would end Bump. Every
// decision about what the bytes are — keys, chunking, sealing, message types — is the Rust
// `RepeaterSetupSession`'s, so this file only finds, connects, writes and listens. One
// conversation at a time: a new connect ends the one before it.

/// The codes JS matches on (`IrohLocation.types.ts`), passed explicitly so ExpoModulesCore does not
/// derive an `ERR_…` code from the name.
private func setupError(_ code: String, _ message: String) -> Exception {
  Exception(name: code, description: message, code: code)
}

private let boardCode = "RepeaterSetupBoard"
private let timeoutCode = "RepeaterSetupTimeout"

/// The JS-facing calls. `IrohLocationModule` registers these and nothing else.
enum RepeaterSetup {
  static func supported() async -> Bool {
    await RepeaterSetupLink.shared.supported()
  }

  static func pick() async throws -> [String: Any]? {
    try await RepeaterSetupLink.shared.pick()
  }

  static func connect(accessoryId: String) async throws -> [String: Any] {
    guard let id = UUID(uuidString: accessoryId) else {
      throw setupError("RepeaterSetupNotConnected", "not a board id: \(accessoryId)")
    }
    return try await RepeaterSetupLink.shared.connect(id)
  }

  static func scan() async throws -> [[String: Any]] {
    guard case .networks(let networks) = try await RepeaterSetupLink.shared.call(.scan, seconds: 20)
    else { throw unexpected() }
    return networks.map { ["ssid": $0.ssid, "rssi": Double($0.rssi), "open": $0.open] }
  }

  static func join(ssid: String, password: String) async throws -> [String: Any] {
    let reply = try await RepeaterSetupLink.shared.call(.join(ssid: ssid, password: password), seconds: 60)
    guard case .joined(let address, let error) = reply else { throw unexpected() }
    return ["address": address ?? NSNull(), "error": error ?? NSNull()]
  }

  /// Name the board (`nil` clears it); resolves with the name as the board kept it.
  static func name(_ name: String?) async throws -> [String: Any] {
    let reply = try await RepeaterSetupLink.shared.call(.name(name: name), seconds: 15)
    guard case .named(let kept, let error) = reply else { throw unexpected() }
    if let error { throw setupError(boardCode, error) }
    return ["name": kept ?? NSNull()]
  }

  static func claim() async throws -> [String: Any] {
    guard case .claim(let url, let claimed) = try await RepeaterSetupLink.shared.call(.claim, seconds: 15)
    else { throw unexpected() }
    return ["url": url ?? NSNull(), "claimed": claimed]
  }

  /// Never throws: a goodbye that does not arrive is the board's to time out. `forget` is for
  /// Android's companion association; iOS keeps no pairing for a board, so there is nothing more.
  static func end(forget _: Bool) async {
    await RepeaterSetupLink.shared.end()
  }

  private static func unexpected() -> Exception {
    setupError("RepeaterSetupFailed", "the board answered something else")
  }
}

// MARK: - CoreBluetooth

/// The GATT link and the conversation on it. Every field is touched only on `queue`, which is
/// also CoreBluetooth's delegate queue; callers wait through `wait`, which re-checks its
/// condition after every delegate event.
private final class RepeaterSetupLink: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate,
  @unchecked Sendable
{
  static let shared = RepeaterSetupLink()

  private let queue = DispatchQueue(label: "com.unrealjune.irohlocation.repeater-setup")
  private let serviceId: CBUUID
  private let rxId: CBUUID
  private let txId: CBUUID

  private var central: CBCentralManager?
  /// Boards the last scan saw, so connect can find one `retrievePeripherals` does not know yet.
  private var seen: [UUID: CBPeripheral] = [:]
  private var scanBest: [UUID: (rssi: Int, name: String?)] = [:]
  private var scanDone: (([String: Any]?) -> Void)?
  private var scans: UInt64 = 0
  private var peripheral: CBPeripheral?
  private var rx: CBCharacteristic?
  private var tx: CBCharacteristic?
  private var session: RepeaterSetupSession?
  private var connected = false
  private var discoveredServices = false
  private var discoveredCharacteristics = false
  private var notifying = false
  private var ready = false
  private var writeOutstanding = false
  private var replies: [RepeaterSetupReply] = []
  /// A failure every waiter sees: a dropped link, a failed discovery, a refused write.
  private var failure: Exception?

  /// Whose turn it is. A token rather than a flag, because a connect takes over from a call still
  /// in flight, and that call's release must not free the newer one.
  private var turn: UInt64?
  private var turns: UInt64 = 0

  private struct Waiter {
    let id: UInt64
    let check: () throws -> Any?
    let resume: (Result<Any, Error>) -> Void
  }
  private var waiter: Waiter?
  private var waiters: UInt64 = 0

  private override init() {
    let gatt = repeaterSetupGatt()
    serviceId = CBUUID(string: gatt.service)
    rxId = CBUUID(string: gatt.rx)
    txId = CBUUID(string: gatt.tx)
    super.init()
  }

  /// Our own manager, on our queue, created on first use and kept. No power alert: the app
  /// decides how to ask.
  private func ensureCentral() {
    if central == nil {
      central = CBCentralManager(
        delegate: self, queue: queue, options: [CBCentralManagerOptionShowPowerAlertKey: false])
    }
  }

  /// The manager's state once it has settled (CoreBluetooth reports it only through the delegate,
  /// so the first read waits up to ~2 s for it rather than answering `unknown`).
  private func settledState() async -> CBManagerState {
    queue.sync { ensureCentral() }
    var state = CBManagerState.unknown
    for _ in 0..<40 {
      state = queue.sync { central?.state ?? .unknown }
      if state != .unknown && state != .resetting { break }
      try? await Task.sleep(nanoseconds: 50_000_000)
    }
    return state
  }

  // MARK: Finding a board

  func supported() async -> Bool {
    switch CBManager.authorization {
    case .denied, .restricted: return false
    // Creating a manager now would raise the OS prompt, and prompts belong to PermissionsGate.
    case .notDetermined: return true
    default: return await settledState() != .unsupported
    }
  }

  /// Scan for the setup service for up to 8 s, ending 1.5 s after the first board answers, and
  /// return the strongest one; `nil` when none did.
  func pick() async throws -> [String: Any]? {
    switch await settledState() {
    case .poweredOn: break
    case .unauthorized:
      throw setupError("RepeaterSetupFailed", "Bluetooth permission is needed to find the repeater")
    case .poweredOff: throw setupError("RepeaterSetupFailed", "Bluetooth is off")
    case .unsupported: throw setupError("RepeaterSetupUnsupported", "this phone has no Bluetooth LE")
    default: throw setupError("RepeaterSetupFailed", "Bluetooth is not ready")
    }
    return await withCheckedContinuation { continuation in
      queue.async { [self] in
        finishScan()  // a scan already running answers nil; the newer one wins
        scans += 1
        let id = scans
        scanBest.removeAll()
        scanDone = { continuation.resume(returning: $0) }
        central?.scanForPeripherals(withServices: [serviceId], options: nil)
        queue.asyncAfter(deadline: .now() + 8) { [self] in if scans == id { finishScan() } }
      }
    }
  }

  private func finishScan() {
    guard let done = scanDone else { return }
    scanDone = nil
    central?.stopScan()
    let best = scanBest.max { $0.value.rssi < $1.value.rssi }
    scanBest.removeAll()
    guard let best else { return done(nil) }
    done(["accessoryId": best.key.uuidString, "name": best.value.name ?? seen[best.key]?.name ?? NSNull()])
  }

  // MARK: Conversation

  func connect(_ id: UUID) async throws -> [String: Any] {
    let deadline = DispatchTime.now() + 20
    let token: UInt64 = queue.sync {
      teardown(setupError("RepeaterSetupNotConnected", "a newer setup conversation started"))
      return takeTurn()
    }
    defer { queue.async { self.release(token) } }
    do {
      try await wait(deadline, start: { [self] in ensureCentral() }) { [self] () throws -> Void? in
        switch central?.state {
        case .poweredOn: return ()
        case .unsupported: throw setupError("RepeaterSetupUnsupported", "this phone has no Bluetooth LE")
        case .unauthorized: throw setupError("RepeaterSetupFailed", "Bluetooth is not allowed for the app")
        default: return nil
        }
      }
      try await wait(deadline, start: { [self] in
        guard let central, let found = central.retrievePeripherals(withIdentifiers: [id]).first ?? seen[id] else {
          throw setupError("RepeaterSetupNotConnected", "the board is not known to Bluetooth")
        }
        found.delegate = self
        peripheral = found
        central.connect(found)
      }) { [self] in connected ? () : nil }
      try await wait(deadline, start: { [self] in
        let peripheral = peripheral!
        // One chunk per ATT write: the MTU less 3 (Rust's contract). The with-response length is
        // 512 regardless of MTU, which would push every write through a long (prepared) write.
        let chunk = min(
          peripheral.maximumWriteValueLength(for: .withoutResponse),
          peripheral.maximumWriteValueLength(for: .withResponse), 512)
        session = RepeaterSetupSession(maxChunk: UInt32(chunk))
        peripheral.discoverServices([serviceId])
      }) { [self] in discoveredServices ? () : nil }
      try await wait(deadline, start: { [self] in
        guard let service = peripheral?.services?.first(where: { $0.uuid == serviceId }) else {
          throw setupError("RepeaterSetupFailed", "the board offers no setup service")
        }
        peripheral?.discoverCharacteristics([rxId, txId], for: service)
      }) { [self] in discoveredCharacteristics ? () : nil }
      try await wait(deadline, start: { [self] in
        guard rx != nil, let tx else {
          throw setupError("RepeaterSetupFailed", "the board's setup service is incomplete")
        }
        peripheral?.setNotifyValue(true, for: tx)
      }) { [self] in notifying ? () : nil }
      let hello = try queue.sync { try session!.hello() }
      guard case .ready = try await exchange(hello, deadline) else { throw unexpected() }
      queue.sync { ready = true }
      let sealed = try queue.sync { try session!.seal(request: .info) }
      guard case .info(let endpointId, let name, let firmware, let wifi, let claimed) = try await exchange(sealed, deadline)
      else { throw unexpected() }
      return [
        "endpointId": endpointId, "name": name ?? NSNull(), "firmware": firmware,
        "wifi": wifi ?? NSNull(), "claimed": claimed,
      ]
    } catch {
      queue.sync { if turn == token { teardown(nil) } }
      throw mapped(error)
    }
  }

  /// One request, one reply. A transport failure (timeout, refused write, garbled reply) ends the
  /// conversation, because a late reply would otherwise be read as the answer to the next request.
  func call(_ request: RepeaterSetupRequest, seconds: Double) async throws -> RepeaterSetupReply {
    let deadline = DispatchTime.now() + seconds
    let (token, chunks): (UInt64, [Data]) = try queue.sync {
      guard let session, ready else {
        throw setupError("RepeaterSetupNotConnected", "no board is connected")
      }
      guard turn == nil else { throw setupError("RepeaterSetupFailed", "another request is in flight") }
      return (takeTurn(), try session.seal(request: request))
    }
    defer { queue.async { self.release(token) } }
    do {
      return try await exchange(chunks, deadline)
    } catch let e as Exception where e.code == boardCode {
      throw e
    } catch {
      queue.sync { if turn == token { teardown(nil) } }
      throw mapped(error)
    }
  }

  /// Say goodbye if the board is idle and ready, then drop the link. Never throws.
  func end() async {
    let goodbye: (UInt64, [Data])? = queue.sync {
      guard turn == nil, ready, let chunks = try? session?.seal(request: .done) else { return nil }
      return (takeTurn(), chunks)
    }
    if let goodbye {
      _ = try? await exchange(goodbye.1, .now() + 3)
      queue.sync { release(goodbye.0) }
    }
    queue.sync { teardown(setupError("RepeaterSetupNotConnected", "the setup conversation ended")) }
  }

  /// Write each chunk with response, in order, then wait for the reply they make up.
  private func exchange(_ chunks: [Data], _ deadline: DispatchTime) async throws -> RepeaterSetupReply {
    queue.sync { replies.removeAll() }
    for chunk in chunks {
      try await wait(deadline, start: { [self] in
        guard let peripheral, let rx else { throw setupError("RepeaterSetupNotConnected", "no board is connected") }
        writeOutstanding = true
        peripheral.writeValue(chunk, for: rx, type: .withResponse)
      }) { [self] in writeOutstanding ? nil : () }
    }
    let reply: RepeaterSetupReply = try await wait(deadline) { [self] in
      replies.isEmpty ? nil : replies.removeFirst()
    }
    if case .error(let message) = reply { throw setupError(boardCode, message) }
    return reply
  }

  // MARK: Waiting (on queue)

  /// Run `start` on the queue, then resolve with the first non-nil `check` after any event, or
  /// throw: `failure` once set, `RepeaterSetupTimeout` at `deadline`.
  private func wait<T>(
    _ deadline: DispatchTime, start: (() throws -> Void)? = nil, _ check: @escaping () throws -> T?
  ) async throws -> T {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<T, Error>) in
      queue.async { [self] in
        waiters += 1
        let id = waiters
        waiter = Waiter(
          id: id, check: { try check() },
          resume: { result in continuation.resume(with: result.map { $0 as! T }) })
        do { try start?() } catch {
          finishWaiter(.failure(error))
          return
        }
        queue.asyncAfter(deadline: deadline) { [self] in
          if waiter?.id == id { finishWaiter(.failure(setupError(timeoutCode, "the board did not answer in time"))) }
        }
        poke()
      }
    }
  }

  private func poke() {
    guard let current = waiter else { return }
    if let failure { return finishWaiter(.failure(failure)) }
    do {
      if let value = try current.check() { finishWaiter(.success(value)) }
    } catch {
      finishWaiter(.failure(error))
    }
  }

  private func finishWaiter(_ result: Result<Any, Error>) {
    guard let current = waiter else { return }
    waiter = nil
    current.resume(result)
  }

  private func takeTurn() -> UInt64 {
    turns += 1
    turn = turns
    return turns
  }

  private func release(_ token: UInt64) {
    if turn == token { turn = nil }
  }

  /// Drop the link and the session. A waiter still pending fails with `reason`.
  private func teardown(_ reason: Exception?) {
    if let reason, waiter != nil { finishWaiter(.failure(reason)) }
    if let peripheral { central?.cancelPeripheralConnection(peripheral) }
    peripheral = nil
    rx = nil
    tx = nil
    session = nil
    connected = false
    discoveredServices = false
    discoveredCharacteristics = false
    notifying = false
    ready = false
    writeOutstanding = false
    replies.removeAll()
    failure = nil
    turn = nil
  }

  /// The link went away under us: fail whoever waits, then forget it.
  private func lose(_ message: String) {
    failure = setupError("RepeaterSetupDisconnected", message)
    poke()
    teardown(nil)
  }

  private func mapped(_ error: Error) -> Error {
    if error is Exception { return error }
    return setupError("RepeaterSetupFailed", "\(error)")
  }

  private func unexpected() -> Exception {
    setupError("RepeaterSetupFailed", "the board answered something else")
  }

  // MARK: CBCentralManagerDelegate

  func centralManagerDidUpdateState(_ central: CBCentralManager) {
    // Bluetooth turned off, or the authorization withdrawn: the peripheral is gone without a
    // disconnect callback.
    if central.state != .poweredOn {
      finishScan()
      if peripheral != nil { return lose("Bluetooth turned off") }
    }
    poke()
  }

  func centralManager(
    _ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
    advertisementData: [String: Any], rssi: NSNumber
  ) {
    guard scanDone != nil else { return }
    // 127 is CoreBluetooth's "no reading"; rank it below any real one.
    let strength = rssi.intValue == 127 ? Int.min : rssi.intValue
    let name = advertisementData[CBAdvertisementDataLocalNameKey] as? String ?? peripheral.name
    seen[peripheral.identifier] = peripheral
    if scanBest.isEmpty {
      let id = scans
      queue.asyncAfter(deadline: .now() + 1.5) { [self] in if scans == id { finishScan() } }
    }
    if let known = scanBest[peripheral.identifier], known.rssi >= strength { return }
    scanBest[peripheral.identifier] = (strength, name)
  }

  func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
    guard peripheral === self.peripheral else { return }
    connected = true
    poke()
  }

  func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
    guard peripheral === self.peripheral else { return }
    lose("could not connect to the board: \(error?.localizedDescription ?? "unknown")")
  }

  func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
    guard peripheral === self.peripheral else { return }
    lose("the board disconnected: \(error?.localizedDescription ?? "no reason given")")
  }

  // MARK: CBPeripheralDelegate

  func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
    guard peripheral === self.peripheral else { return }
    if let error { failure = setupError("RepeaterSetupFailed", "service discovery: \(error.localizedDescription)") }
    discoveredServices = true
    poke()
  }

  func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
    guard peripheral === self.peripheral else { return }
    if let error {
      failure = setupError("RepeaterSetupFailed", "characteristic discovery: \(error.localizedDescription)")
    }
    rx = service.characteristics?.first { $0.uuid == rxId }
    tx = service.characteristics?.first { $0.uuid == txId }
    discoveredCharacteristics = true
    poke()
  }

  func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
    guard peripheral === self.peripheral, characteristic.uuid == txId else { return }
    if let error {
      failure = setupError("RepeaterSetupFailed", "subscribing to the board: \(error.localizedDescription)")
    }
    notifying = characteristic.isNotifying
    poke()
  }

  func peripheral(_ peripheral: CBPeripheral, didWriteValueFor characteristic: CBCharacteristic, error: Error?) {
    guard peripheral === self.peripheral, characteristic.uuid == rxId else { return }
    if let error { failure = setupError("RepeaterSetupFailed", "writing to the board: \(error.localizedDescription)") }
    writeOutstanding = false
    poke()
  }

  func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
    guard peripheral === self.peripheral, characteristic.uuid == txId, let chunk = characteristic.value,
      let session
    else { return }
    // Fed as they arrive, not when someone waits: a reply can land between the last write's
    // response and the wait that follows it.
    do {
      if let reply = try session.feed(chunk: chunk) { replies.append(reply) }
    } catch {
      failure = setupError("RepeaterSetupFailed", "a garbled message from the board: \(error)")
    }
    poke()
  }
}
