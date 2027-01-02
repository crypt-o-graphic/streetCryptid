import CoreLocation
import Foundation
import UIKit

/// The Location Push Service Extension: what runs when the wake service's push reaches a parked
/// iPhone whose app iOS has stopped running (`docs/social/LOCATION-PUSH-PLAN.md`).
///
/// ## What one wake does
///
/// Takes ONE fresh position, then hands it to `wakeDrain` in the Rust core, which runs the app's
/// own drain over the state the app keeps in the App Group (`docs/social/ONE-PATH.md`) and pushes
/// what it seals over iroh to the stash and to the repeaters carrying this phone's trail. Until
/// the app has moved its state there, `wakePublish` spends a ticket from the wake kit instead.
/// That is all. It starts no node of the app's identity, pulls nothing and wakes nothing else.
///
/// This target is NOT part of the pod. It is three source files (this one, `WakeShared.swift`
/// and the generated bindings) linked against the same Rust library the app uses, so there is
/// one implementation of sealing and sending, and no Expo, React or UIKit app code in a process
/// iOS gives about thirty seconds and a small memory limit.
///
/// ## Why every step is recorded twice
///
/// Nobody is holding the phone when this runs, the process may be ended at any line, and a
/// phone that needed the wake is by definition one that has gone quiet. So:
///
/// - `WakeExtensionLedger` counts each wake's beginning and ending in the App Group's defaults
///   before and after the work. The app reports them as `wake.ext_*` on `device.health`. A wake
///   that began and never ended is counted by the next one (`ext_died`).
/// - `wake.extension` (here) and `wake.push` (Rust) are spans, spooled to disk in the App Group
///   and sent on this wake if there is time, else on a later one.
///
/// iOS creates one instance per push, and may reuse the process.
final class LocationPushService: NSObject, CLLocationPushServiceExtension,
  CLLocationManagerDelegate
{
  /// What iOS is taken to allow one wake. Apple documents no number; developers report about
  /// thirty seconds, and `serviceExtensionWillTerminate` is the only warning.
  private static let allowanceSeconds: TimeInterval = 24
  private static let fixTimeoutSeconds: TimeInterval = 8
  /// Older than this is a cached position: what the phone already knew.
  private static let maxFixAgeSeconds: TimeInterval = 30
  /// Kept back from the publish's budget for recording the wake and sending its telemetry.
  private static let reserveSeconds: TimeInterval = 4
  private static let flushSeconds: TimeInterval = 2.5

  private static var wakesInProcess: UInt32 = 0
  private static var telemetryConfigured = false

  private let lock = NSLock()
  private var completion: (() -> Void)?
  private var manager: CLLocationManager?
  private var onFix: ((CLLocation?, String) -> Void)?

  private var started = Date()
  private var cpuStartMs: UInt64?
  private var prior: (unfinished: Int, sinceLastS: UInt64?) = (0, nil)
  private var fixOutcome = "skipped"
  private var fixWaitMs: UInt64 = 0
  private var fix: CLLocation?
  private var authorization = "unknown"
  private var precise: Bool?
  private var budgetMs: UInt64 = 0

  // MARK: - CLLocationPushServiceExtension

  func didReceiveLocationPushPayload(
    _ payload: [String: Any], completion: @escaping () -> Void
  ) {
    // Counted before anything that can fail or hang.
    started = Date()
    cpuStartMs = Self.processCpuMs()
    prior = WakeExtensionLedger.begin()
    lock.lock()
    self.completion = completion
    Self.wakesInProcess += 1
    lock.unlock()
    // Core Location delivers to the run loop of the thread that made the manager.
    DispatchQueue.main.async { self.run() }
  }

  func serviceExtensionWillTerminate() {
    // iOS is ending us: no time to send anything. The counters are what survives.
    finish("terminated", flush: false)
  }

  // MARK: - One wake

  private func run() {
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.allowanceSeconds) { [weak self] in
      self?.finish("deadline")
    }
    guard WakeShared.defaults?.bool(forKey: WakeShared.enabledKey) == true else {
      return finish("disabled")
    }
    Self.startTelemetry()
    let (seed, status) = WakeShared.identity()
    guard let seed else {
      // Before the first unlock since a reboot nothing of ours can be read. The app's own launch
      // waits for the unlock too (`ProtectedDataGate`).
      let locked = status == errSecInteractionNotAllowed
      return finish(locked ? "locked" : "no_identity", error: "keychain \(status)")
    }
    guard let kitDir = WakeShared.kitDirectory else { return finish("no_container") }

    let battery = Self.battery()
    // The app stops publishing below 5% unless charging (`gate::SUSPEND_BELOW_LEVEL`); so do we.
    if let level = battery.level, level < 0.05, !battery.charging {
      return finish("low_battery")
    }
    let lowBattery = battery.level.map { $0 < 0.15 && !battery.charging } ?? false

    let lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
    // The app's own drain over the state the app keeps in the group, when it is there: the
    // real counter, gate and ratchet, nothing set aside (`wake_drain.rs`). Before the app has
    // moved its state there (or kept what a drain needs beside it) the drain answers
    // `not_ready`, and the wake spends a ticket from the kit instead.
    let stateRoot = WakeShared.movedStateRoot
    let hasKit = WakeShared.kitFile.map { FileManager.default.fileExists(atPath: $0.path) } ?? false

    let publish: (CLLocation?) -> Void = { [weak self] location in
      guard let self else { return }
      let fix = location.map(Self.locationFix)
      let remainingMs: () -> UInt64 = {
        let spent = Date().timeIntervalSince(self.started)
        return UInt64(max(0, Self.allowanceSeconds - spent - Self.reserveSeconds) * 1000)
      }
      self.budgetMs = remainingMs()
      Task {
        if let stateRoot {
          let report = await wakeDrain(
            stateRoot: stateRoot.path, identitySeed: seed, fix: fix,
            battery: BatteryState(
              level: battery.level ?? 1.0, charging: battery.charging, lowPower: lowPower),
            budgetMs: self.budgetMs)
          if report.outcome != "not_ready" || !hasKit {
            return self.finish(report.outcome, report: report)
          }
        }
        let report = await wakePublish(
          kitDir: kitDir.path, identitySeed: seed, fix: fix, lowBattery: lowBattery,
          budgetMs: remainingMs())
        self.finish(report.outcome, report: report)
      }
    }

    // Nothing to publish with: do not turn the GPS on to learn that.
    guard stateRoot != nil || hasKit else { return publish(nil) }
    requestFix { [weak self] location, outcome in
      guard let self else { return }
      self.fix = location
      self.fixOutcome = outcome
      self.fixWaitMs = UInt64(max(0, Date().timeIntervalSince(self.started)) * 1000)
      publish(location)
    }
  }

  /// Record the wake and hand control back to iOS, exactly once.
  private func finish(
    _ outcome: String, report: WakeReport? = nil, error: String? = nil, flush: Bool = true
  ) {
    lock.lock()
    guard let completion else {
      lock.unlock()
      return
    }
    self.completion = nil
    lock.unlock()

    let wallMs = UInt64(max(0, Date().timeIntervalSince(started)) * 1000)
    let memory = Self.memory()
    let battery = Self.battery()

    var ending = WakeExtensionLedger.Ending(outcome: outcome)
    ending.freshFix = report?.freshFix ?? false
    ending.irohFinished = report?.irohFinished ?? 0
    ending.iroh = report?.iroh ?? "none"
    ending.irohFetched = report?.irohFetched ?? 0
    // Only a wake that spent a ticket has these: a drain's report leaves both at zero.
    let fromKit = report.map { $0.seq != nil && $0.kitAgeMs > 0 } ?? false
    ending.ticketsLeft = fromKit ? report?.ticketsLeft : nil
    ending.kitAgeMs = fromKit ? report?.kitAgeMs : nil
    ending.wallMs = wallMs
    ending.footprintPeak = memory.peak
    ending.error = error ?? report?.error
    WakeExtensionLedger.end(ending)

    let info = Bundle.main.infoDictionary
    let build = [info?["CFBundleShortVersionString"], info?["CFBundleVersion"]]
      .compactMap { $0 as? String }.joined(separator: "+")
    let cpuMs: UInt64? = {
      guard let start = cpuStartMs, let now = Self.processCpuMs(), now >= start else { return nil }
      return now - start
    }()
    recordWakeExtension(
      event: WakeExtensionEvent(
        outcome: outcome,
        fix: fixOutcome,
        fixWaitMs: fixWaitMs,
        fixAccuracyM: fix?.horizontalAccuracy,
        fixAgeMs: fix.map { UInt64(max(0, -$0.timestamp.timeIntervalSinceNow) * 1000) },
        authorization: authorization,
        precise: precise,
        budgetMs: budgetMs,
        wallMs: wallMs,
        cpuMs: cpuMs,
        footprintBytes: memory.footprint,
        footprintPeakBytes: memory.peak,
        availableBytes: memory.available,
        lowPower: ProcessInfo.processInfo.isLowPowerModeEnabled,
        batteryPct: battery.level.map { UInt32(max(0, min(100, ($0 * 100).rounded()))) },
        wakesInProcess: Self.wakesInProcess,
        sinceLastWakeS: prior.sinceLastS,
        unfinishedBefore: UInt32(prior.unfinished),
        build: build.isEmpty ? nil : build))
    NSLog(
      "[sc-wake] \(outcome) iroh=\(ending.iroh) fetched=\(ending.irohFetched) fix=\(fixOutcome) "
        + "wall_ms=\(wallMs) footprint=\(memory.footprint ?? 0)")

    guard flush, Self.telemetryConfigured else { return completion() }
    // Send what this wake recorded while we still can; anything unsent stays in the spool for
    // the next wake. Bounded: a slow collector must not be what iOS remembers about us.
    let done = DispatchSemaphore(value: 0)
    Task {
      await flushTelemetry()
      done.signal()
    }
    DispatchQueue.global(qos: .utility).async {
      _ = done.wait(timeout: .now() + Self.flushSeconds)
      completion()
    }
  }

  // MARK: - One position

  private func requestFix(_ done: @escaping (CLLocation?, String) -> Void) {
    let manager = CLLocationManager()
    self.manager = manager
    switch manager.authorizationStatus {
    case .authorizedAlways: authorization = "always"
    case .authorizedWhenInUse: authorization = "when_in_use"
    case .denied: authorization = "denied"
    case .restricted: authorization = "restricted"
    case .notDetermined: authorization = "not_determined"
    @unknown default: authorization = "unknown"
    }
    precise = manager.accuracyAuthorization == .fullAccuracy
    guard authorization == "always" || authorization == "when_in_use" else {
      // Still worth a publish: the app's last position, resent, says the phone is alive.
      return done(nil, "denied")
    }
    onFix = done
    manager.delegate = self
    manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
    manager.requestLocation()
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.fixTimeoutSeconds) { [weak self] in
      self?.answerFix(nil, "timeout")
    }
  }

  private func answerFix(_ location: CLLocation?, _ outcome: String) {
    guard let onFix else { return }
    self.onFix = nil
    manager?.delegate = nil
    manager?.stopUpdatingLocation()
    onFix(location, outcome)
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    let fresh = locations.last {
      $0.horizontalAccuracy >= 0
        && abs($0.timestamp.timeIntervalSinceNow) <= Self.maxFixAgeSeconds
    }
    answerFix(fresh, fresh == nil ? "stale" : "fresh")
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    answerFix(nil, "error")
  }

  private static func locationFix(_ location: CLLocation) -> LocationFix {
    LocationFix(
      lat: location.coordinate.latitude,
      lon: location.coordinate.longitude,
      accuracyM: location.horizontalAccuracy,
      headingDeg: location.course >= 0 ? location.course : 0,
      ts: UInt64(location.timestamp.timeIntervalSince1970 * 1000),
      state: nil,
      publishedDeltaS: nil,
      limits: nil)
  }

  // MARK: - Telemetry

  /// Point the Rust exporter where the app's points, once per process, with a spool of our own.
  /// A store build configures nothing, so this does nothing there.
  private static func startTelemetry() {
    guard !telemetryConfigured, let defaults = WakeShared.defaults,
      let endpoint = defaults.string(forKey: WakeShared.otelEndpointKey), !endpoint.isEmpty
    else { return }
    if let spool = WakeShared.extensionSpoolDirectory {
      try? FileManager.default.createDirectory(at: spool, withIntermediateDirectories: true)
      _ = setTelemetrySpoolDir(dir: spool.path)
    }
    let instance = defaults.string(forKey: WakeShared.otelInstanceKey) ?? "wake"
    telemetryConfigured = configureTelemetry(endpoint: endpoint, instanceId: instance)
  }

  // MARK: - The process, as iOS judges it

  private static func battery() -> (level: Double?, charging: Bool) {
    let device = UIDevice.current
    device.isBatteryMonitoringEnabled = true
    let level = device.batteryLevel
    let charging = device.batteryState == .charging || device.batteryState == .full
    return (level >= 0 ? Double(level) : nil, charging)
  }

  private static func processCpuMs() -> UInt64? {
    var time = timespec()
    guard clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &time) == 0 else { return nil }
    return UInt64(time.tv_sec) * 1000 + UInt64(time.tv_nsec) / 1_000_000
  }

  /// `phys_footprint` is the number an extension's memory limit is judged by.
  private static func memory() -> (footprint: UInt64?, peak: UInt64?, available: UInt64?) {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(
      MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
    let result = withUnsafeMutablePointer(to: &info) {
      $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
        task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
      }
    }
    let available = UInt64(os_proc_available_memory())
    guard result == KERN_SUCCESS else { return (nil, nil, available) }
    let peak = info.ledger_phys_footprint_peak
    return (UInt64(info.phys_footprint), peak > 0 ? UInt64(peak) : nil, available)
  }
}
