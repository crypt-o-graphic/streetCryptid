import Darwin
import Foundation
import UIKit
import os

/// `process.footprint` from the iOS process — see `process_memory.rs` for why it exists.
///
/// MetricKit says how often iOS killed the app for memory and how high it peaked, once a day and
/// after the fact. This says what the footprint was at the moments that decide a kill: on the
/// location-runtime pulse, when the app goes off screen (`background`), once things have settled
/// there (`background_settled`), when it comes back (`foreground`), and on a memory warning — the
/// last thing a process killed for memory gets to say. Every read here is a cheap Mach call; none
/// touches main, so the pulse can take it even while main is stalled.
///
/// It also HOLDS the process awake for `releaseHold` after going off screen, under a
/// background task. On 2026-12-01..03 84f86b144a was suspended within seconds of being backgrounded
/// while parked (the 15 s `background_settled` never came, and the pulse stopped every time it
/// parked), and a suspended process is the one jetsam takes first, biggest first, with no warning.
/// The map gives its memory back after 20 s off screen (`map-release.ts`), a JS timer that does not
/// run in a suspended process; the hold is what lets it run, and `released` at the end of it is
/// what the process kept once it had.
enum ProcessFootprintSampler {
  /// How long after going off screen the second sample waits: long enough for React, Skia and the
  /// map to have reacted to the transition, short enough that a resident process still runs it.
  private static let settleDelay: TimeInterval = 15
  /// How long the process is held awake off screen: the map's 20 s (`MAP_RELEASE_AFTER_MS`), its
  /// unmount, and margin. Well inside the ~30 s iOS grants a background task.
  private static let releaseHold: TimeInterval = 25
  /// The hold in progress (main only), and which trip off screen it belongs to.
  private static var holdTask: UIBackgroundTaskIdentifier = .invalid
  private static var holdGeneration = 0

  private static let lock = NSLock()
  private static var installed = false
  private static var appState: String?
  private static let queue = DispatchQueue(label: "sc.process-footprint", qos: .utility)

  /// Observe the app's transitions and memory warnings. Idempotent; call on main at launch.
  static func install() {
    dispatchPrecondition(condition: .onQueue(.main))
    lock.lock()
    let first = !installed
    installed = true
    lock.unlock()
    guard first else { return }
    setState(UIApplication.shared.applicationState)

    // Since SDK 58 the app runs the scene life cycle, so both the scene's notifications and the
    // application's are observed; `transition` samples only on a real change, so a transition
    // reported twice is sampled once.
    let center = NotificationCenter.default
    let observe: (Notification.Name, UIApplication.State) -> Void = { name, state in
      center.addObserver(forName: name, object: nil, queue: .main) { _ in transition(to: state) }
    }
    observe(UIApplication.didEnterBackgroundNotification, .background)
    observe(UIScene.didEnterBackgroundNotification, .background)
    observe(UIApplication.willEnterForegroundNotification, .inactive)
    observe(UIScene.willEnterForegroundNotification, .inactive)
    observe(UIApplication.willResignActiveNotification, .inactive)
    observe(UIScene.willDeactivateNotification, .inactive)
    observe(UIApplication.didBecomeActiveNotification, .active)
    observe(UIScene.didActivateNotification, .active)
    center.addObserver(
      forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main
    ) { _ in
      sample(trigger: "memory_warning")
    }
  }

  /// Record a change of state, sampling on the two that matter: off screen, and back.
  private static func transition(to state: UIApplication.State) {
    let before = currentState()
    setState(state)
    let now = currentState()
    guard now != before else { return }
    if now == "background" {
      sample(trigger: "background")
      beginReleaseHold()
      queue.asyncAfter(deadline: .now() + settleDelay) {
        guard currentState() == "background" else { return }
        sample(trigger: "background_settled")
      }
    } else if before == "background" {
      endReleaseHold()
      sample(trigger: "foreground")
    }
  }

  /// Keep the process running while the map releases its memory. Main only, like every
  /// `beginBackgroundTask` here. Ends with a `released` sample, on return to the screen, or when
  /// iOS takes the time back — whichever is first.
  private static func beginReleaseHold() {
    endReleaseHold()
    holdGeneration += 1
    let generation = holdGeneration
    holdTask = UIApplication.shared.beginBackgroundTask(withName: "sc.map-release") {
      endReleaseHold()
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + releaseHold) {
      guard generation == holdGeneration, holdTask != .invalid else { return }
      // Taken off main (it takes the malloc zone locks), and the hold lets go only after it.
      queue.async {
        if currentState() == "background" { sample(trigger: "released") }
        DispatchQueue.main.async {
          guard generation == holdGeneration else { return }
          endReleaseHold()
        }
      }
    }
  }

  private static func endReleaseHold() {
    guard holdTask != .invalid else { return }
    let task = holdTask
    holdTask = .invalid
    UIApplication.shared.endBackgroundTask(task)
  }

  /// Take one sample now, from any thread.
  static func sample(trigger: String) {
    let vm = vmInfo()
    let available = UInt64(os_proc_available_memory())
    var zones = malloc_statistics_t()
    // A nil zone sums every zone.
    malloc_zone_statistics(nil, &zones)
    recordProcessFootprint(
      sample: ProcessFootprintSample(
        trigger: trigger,
        appState: currentState(),
        footprintBytes: vm?.footprint,
        footprintPeakBytes: vm?.peak,
        // Zero means the call is unsupported here (a simulator, or a Mac), not a process at its limit.
        availableBytes: available > 0 ? available : nil,
        residentBytes: vm?.resident,
        uptimeMs: uptimeMs(),
        internalBytes: vm?.dirty,
        compressedBytes: vm?.compressed,
        graphicsBytes: vm?.graphics,
        mallocInUseBytes: zones.size_in_use > 0 ? UInt64(zones.size_in_use) : nil,
        systemFreeBytes: systemFreeBytes()))
  }

  private static func setState(_ state: UIApplication.State) {
    let name: String
    switch state {
    case .active: name = "active"
    case .inactive: name = "inactive"
    case .background: name = "background"
    @unknown default: name = "unknown"
    }
    lock.lock()
    appState = name
    lock.unlock()
  }

  private static func currentState() -> String? {
    lock.lock()
    defer { lock.unlock() }
    return appState
  }

  private struct VMInfo {
    let footprint: UInt64
    let peak: UInt64?
    let resident: UInt64
    let dirty: UInt64
    let compressed: UInt64
    let graphics: UInt64?
  }

  /// `TASK_VM_INFO` for this task. A ledger field is read only when the kernel filled that far.
  private static func vmInfo() -> VMInfo? {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(
      MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
    let result = withUnsafeMutablePointer(to: &info) { pointer in
      pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
        task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
      }
    }
    guard result == KERN_SUCCESS else { return nil }
    let filled = Int(count) * MemoryLayout<integer_t>.size
    func reaches<T>(_ field: KeyPath<task_vm_info_data_t, T>) -> Bool {
      guard let offset = MemoryLayout<task_vm_info_data_t>.offset(of: field) else { return false }
      return filled >= offset + MemoryLayout<T>.size
    }
    let graphics = info.ledger_tag_graphics_footprint
    return VMInfo(
      footprint: info.phys_footprint,
      peak: reaches(\.ledger_phys_footprint_peak) ? UInt64(info.ledger_phys_footprint_peak) : nil,
      resident: info.resident_size,
      dirty: info.internal,
      compressed: info.compressed,
      graphics: reaches(\.ledger_tag_graphics_footprint) && graphics >= 0 ? UInt64(graphics) : nil
    )
  }

  /// Free and speculative pages on the whole phone, from `host_statistics64`.
  private static func systemFreeBytes() -> UInt64? {
    var stats = vm_statistics64_data_t()
    var count = mach_msg_type_number_t(
      MemoryLayout<vm_statistics64_data_t>.size / MemoryLayout<integer_t>.size)
    let host = mach_host_self()
    defer { mach_port_deallocate(mach_task_self_, host) }
    let result = withUnsafeMutablePointer(to: &stats) { pointer in
      pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
        host_statistics64(host, HOST_VM_INFO64, $0, &count)
      }
    }
    guard result == KERN_SUCCESS else { return nil }
    var pageSize: vm_size_t = 0
    guard host_page_size(host, &pageSize) == KERN_SUCCESS, pageSize > 0 else { return nil }
    return (UInt64(stats.free_count) + UInt64(stats.speculative_count)) * UInt64(pageSize)
  }

  private static func uptimeMs() -> UInt64? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.size
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    guard sysctl(&mib, 4, &info, &size, nil, 0) == 0 else { return nil }
    let start = info.kp_proc.p_starttime
    let started = Double(start.tv_sec) + Double(start.tv_usec) / 1_000_000
    let elapsed = Date().timeIntervalSince1970 - started
    return elapsed >= 0 ? UInt64(elapsed * 1000) : nil
  }
}
