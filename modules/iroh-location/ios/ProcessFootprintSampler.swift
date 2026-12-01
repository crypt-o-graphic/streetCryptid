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
enum ProcessFootprintSampler {
  /// How long after going off screen the second sample waits: long enough for React, Skia and the
  /// map to have reacted to the transition, short enough that a resident process still runs it.
  private static let settleDelay: TimeInterval = 15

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
      queue.asyncAfter(deadline: .now() + settleDelay) {
        guard currentState() == "background" else { return }
        sample(trigger: "background_settled")
      }
    } else if before == "background" {
      sample(trigger: "foreground")
    }
  }

  /// Take one sample now, from any thread.
  static func sample(trigger: String) {
    let vm = vmInfo()
    let available = UInt64(os_proc_available_memory())
    recordProcessFootprint(
      sample: ProcessFootprintSample(
        trigger: trigger,
        appState: currentState(),
        footprintBytes: vm?.footprint,
        footprintPeakBytes: vm?.peak,
        // Zero means the call is unsupported here (a simulator, or a Mac), not a process at its limit.
        availableBytes: available > 0 ? available : nil,
        residentBytes: vm?.resident,
        uptimeMs: uptimeMs()))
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

  /// `TASK_VM_INFO` for this task. The peak is read only when the kernel filled that far.
  private static func vmInfo() -> (footprint: UInt64, peak: UInt64?, resident: UInt64)? {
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
    let peakEnd =
      (MemoryLayout<task_vm_info_data_t>.offset(of: \.ledger_phys_footprint_peak) ?? Int.max)
      + MemoryLayout<UInt64>.size
    return (
      footprint: info.phys_footprint,
      peak: filled >= peakEnd ? UInt64(info.ledger_phys_footprint_peak) : nil,
      resident: info.resident_size
    )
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
