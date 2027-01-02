import Darwin
import Foundation
import UIKit

/// How much of an iOS background wake this app actually spends, recorded durably.
///
/// ## Why this exists
///
/// Every claim in this repo about the background execution budget is inferred from silence after
/// the fact: `last_refresh_age_ms` climbing, a gap between `device.health` records, a MetricKit CPU
/// exception arriving on the launch AFTER the one that offended. `SHIP_MAX_BATCHES = 3` and
/// `HEADLESS_TEARDOWN_TIMEOUT_MS` are asserted as the right discipline with no measured
/// denominator behind either. On 2026-09-18, with 41 CPU exceptions in 7 days already on record,
/// nothing on the device could say how much CPU a wake had used or how long its window had been.
///
/// This is that denominator. It is deliberately the crudest possible instrument — counters, not a
/// log — because the thing being measured is the cost of doing work during a wake, and an
/// instrument that writes rows is part of the problem it is reporting.
///
/// ## Why UserDefaults and not the telemetry journal
///
/// Same argument as `init-watermark.ts` and `teardown-watermark.ts`: a wake that ends before it can
/// ship cannot describe itself. The journal is JS-side and the whole point of the work this
/// measures is that JS may not be running at all. UserDefaults is synchronous, survives the process
/// ending mid-wake, and is readable from Swift on a launch that never boots React.
///
/// The next foreground `device.health` reports whatever accumulated, under `wake.*`.
///
/// ## What the numbers mean
///
/// `CLOCK_PROCESS_CPUTIME_ID` is CPU consumed by this process across all its threads. iOS's
/// `MXCPUExceptionDiagnostic` fires at roughly 48 s of CPU inside a 60 s window, so `cpu_ms_max`
/// approaching 48 000 is not "high", it is the threshold — the same constant every one of those 41
/// diagnostics reported.
///
/// Wall time is `CLOCK_UPTIME_RAW`, which does not advance while the device is asleep: it
/// measures the window we were given, not the hours spent suspended inside it. It used to be
/// `CLOCK_MONOTONIC` on the belief that Darwin's stops in sleep too. It does not (`clock_gettime(3)`:
/// it "will continue to increment while the system is asleep"), and the records said so: an
/// iPhone 16 Pro Max reported `wall_ms_total` of 5.4 billion — 62 days — for one week.
///
/// A window belongs to the process that opened it. `CLOCK_PROCESS_CPUTIME_ID` and the per-thread
/// times start at zero in every process, but the open marks live in UserDefaults, so a window
/// opened by a process iOS then killed used to be closed by the NEXT process against its own
/// clocks: the total clamped to zero while the per-group deltas did not, which is how records
/// came to show groups summing to 70 times `cpu_ms_total`. A window found open from another
/// process is now discarded and counted (`windows_orphaned`), never folded in.
enum BackgroundWakeLedger {
  // MARK: - Keys

  private static let wakes = "sc.bg.wakes"
  private static let bgLaunches = "sc.bg.bg_launches"
  private static let jsBoots = "sc.bg.js_boots"
  private static let cpuTotal = "sc.bg.cpu_ms_total"
  private static let cpuMax = "sc.bg.cpu_ms_max"
  private static let wallTotal = "sc.bg.wall_ms_total"
  private static let lastWake = "sc.bg.last_wake_ms"
  private static let syncs = "sc.bg.syncs"
  private static let dropped = "sc.bg.dropped_captures"
  /// Wall time of the window that set `cpuMax`, so the worst window reads as a RATE. 88 s of CPU is
  /// an exception inside a minute and background noise across twenty; without this, a record from
  /// 2026-09-29 could not say which it was.
  private static let wallAtCpuMax = "sc.bg.wall_ms_at_cpu_max"

  /// Receive-side pulls (`BackgroundLocationRuntime.pullFriendFixes`): what they cost and how they
  /// ended. `syncs` above still counts every pull that ran; these say whether running them is
  /// safe inside the window iOS gives us — see `friend_pull.rs` for the span with the detail.
  private static let pullMsTotal = "sc.bg.pull_ms_total"
  private static let pullMsMax = "sc.bg.pull_ms_max"
  private static let pullCpuMsTotal = "sc.bg.pull_cpu_ms_total"
  /// Pulls that brought at least one entry. Against `syncs`, the share that was worth it.
  private static let pullDelivered = "sc.bg.pull_delivered"
  private static let pullFailed = "sc.bg.pull_failed"
  /// Pulls the budget cut short (at least one namespace ended on the deadline).
  private static let pullDeadlineHits = "sc.bg.pull_deadline_hits"
  /// Pulls that came back well past their budget: the process was frozen inside one.
  private static let pullOverruns = "sc.bg.pull_overruns"
  /// iOS's background-task expiration handler ran while a pull was in flight.
  private static let pullExpired = "sc.bg.pull_expired"
  /// A pull's in-flight mark found by a later one: frozen or killed before it finished.
  private static let pullStranded = "sc.bg.pull_stranded"
  /// Pulls not started because iOS had too little background time left to give one a budget.
  private static let pullNoTime = "sc.bg.pull_no_time"
  /// The in-flight mark. Set before a pull starts, cleared when it returns — so one found by the
  /// NEXT pull is a pull that never returned. Not reset with the counters: it is state, not a count.
  private static let pullOpenAt = "sc.bg.pull_open_at_ms"
  private static let pullOpenTrigger = "sc.bg.pull_open_trigger"
  private static let pullOpenBudget = "sc.bg.pull_open_budget_ms"

  /// Native publish work (`PublishAssertion`): the background-task assertion each capture, heartbeat
  /// and claim runs under, and how it ended. See `PublishAssertion.swift` for why it exists.
  private static let publishBegun = "sc.bg.publish_begun"
  private static let publishCompleted = "sc.bg.publish_completed"
  /// iOS ran the expiration handler while the work was still going: the process was about to be
  /// suspended inside a seal or a push.
  private static let publishExpired = "sc.bg.publish_expired"
  /// Assertions a process began and never ended, found by the NEXT process: it was killed holding
  /// them (jetsam, watchdog, crash) — the one ending neither the work nor its handler can report.
  private static let publishStranded = "sc.bg.publish_stranded"
  /// Publishes that sealed but had no time left to push (`IngestOutcome.push_deferred`).
  private static let publishPushDeferred = "sc.bg.publish_push_deferred"
  private static let publishHeldMsTotal = "sc.bg.publish_held_ms_total"
  private static let publishHeldMsMax = "sc.bg.publish_held_ms_max"
  /// Assertions held right now, and by which process. State, not counts: not reset.
  private static let publishOpen = "sc.bg.publish_open"
  private static let publishOpenProcess = "sc.bg.publish_open_process"

  /// The native refresh (`NativeRefreshTask`, a `BGProcessingTask`): what we asked iOS for and what
  /// it gave. On 2026-12-03 eleven iPhones that each asked for a wake every 15 minutes got about
  /// 60 between them in a week, 44 of those on the field-soak SE, which sits on a charger. Nothing
  /// could say whether the requests were failing, being replaced before they came due, or simply
  /// never chosen, because `submit` errors went only to `NSLog` and a fire left no record of its
  /// own. These are those records.
  private static let refreshSubmitted = "sc.bg.refresh_submitted"
  private static let refreshSubmitFailed = "sc.bg.refresh_submit_failed"
  /// iOS launched the handler. Against `completed` + `expired` + `skipped`, the difference is runs
  /// the process did not survive.
  private static let refreshFired = "sc.bg.refresh_fired"
  private static let refreshCompleted = "sc.bg.refresh_completed"
  /// iOS ran the task's expiration handler before the work finished.
  private static let refreshExpired = "sc.bg.refresh_expired"
  /// Fired with nothing to do: sharing off, or still locked after a reboot.
  private static let refreshSkipped = "sc.bg.refresh_skipped"
  /// How late each run came against the `earliestBeginDate` it was submitted with.
  private static let refreshDelayMsTotal = "sc.bg.refresh_delay_ms_total"
  private static let refreshDelayMsMax = "sc.bg.refresh_delay_ms_max"
  /// State, not counts: not reset. The `earliestBeginDate` of the request we believe is pending
  /// (cleared when it fires or is cancelled), the last submit error, when a run last fired, and
  /// what `getPendingTaskRequests` last said, so our bookkeeping can be checked against iOS's.
  private static let refreshDueAt = "sc.bg.refresh_due_at_ms"
  private static let refreshLastError = "sc.bg.refresh_last_submit_error"
  private static let refreshLastFiredAt = "sc.bg.refresh_last_fired_at_ms"
  private static let refreshOsPending = "sc.bg.refresh_os_pending"
  private static let refreshOsDueAt = "sc.bg.refresh_os_due_at_ms"
  private static let refreshOsProbedAt = "sc.bg.refresh_os_probed_at_ms"

  /// Location-push wakes (`PushWake`): what THIS process did to make them possible. What the
  /// extension did with each push is `WakeExtensionLedger`'s, in the App Group.
  private static let pushUploadFailed = "sc.bg.push_upload_failed"
  private static let kitMinted = "sc.bg.kit_minted"
  private static let kitMintFailed = "sc.bg.kit_mint_failed"
  private static let kitHoldExpired = "sc.bg.kit_hold_expired"
  /// State, not counts: not reset.
  private static let pushRegistrationError = "sc.bg.push_registration_error"
  private static let pushTokenAt = "sc.wake.token_at_ms"
  private static let kitMintedAt = "sc.bg.kit_minted_at_ms"
  private static let kitRecipients = "sc.bg.kit_recipients"
  private static let kitMintError = "sc.bg.kit_mint_error"
  private static let identityShareStatus = "sc.bg.identity_share_status"

  /// Silent pushes (`SilentWake`), which run this process. `received` against the service's
  /// six-hourly schedule says how many Apple and iOS let through; `fix` how many found a fresh
  /// position.
  private static let silentReceived = "sc.bg.silent_received"
  private static let silentCompleted = "sc.bg.silent_completed"
  private static let silentDeadline = "sc.bg.silent_deadline"
  private static let silentSkipped = "sc.bg.silent_skipped"
  private static let silentFix = "sc.bg.silent_fix"
  private static let silentUploadFailed = "sc.bg.silent_upload_failed"
  /// State, not counts: not reset.
  private static let silentLastAt = "sc.bg.silent_last_at_ms"
  private static let silentRegistrationError = "sc.bg.silent_registration_error"
  private static let silentTokenAt = "sc.wake.bg_token_at_ms"

  /// Marks of an open window. Absent means nothing is being timed, which is the ordinary state of a
  /// foregrounded app.
  private static let openCpu = "sc.bg.open_cpu_ms"
  private static let openWall = "sc.bg.open_wall_ms"
  /// Which process opened the window (`processToken`). State, not a count: not reset.
  private static let openProcess = "sc.bg.open_process"
  /// Windows a later process found open and discarded: the process that opened one was killed or
  /// frozen inside it, and its CPU is unknowable from here.
  private static let windowsOrphaned = "sc.bg.windows_orphaned"

  /// Per-thread-group CPU, so a figure says WHERE the time went. Keyed `<prefix><group>`.
  private static let groupTotalPrefix = "sc.bg.cpu_ms."
  private static let groupOpenPrefix = "sc.bg.open_cpu_ms."

  private static var defaults: UserDefaults { .standard }

  // MARK: - Clocks

  /// CPU milliseconds this process has consumed, across every thread.
  static func cpuMs() -> Double {
    var ts = timespec()
    guard clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &ts) == 0 else { return 0 }
    return Double(ts.tv_sec) * 1000 + Double(ts.tv_nsec) / 1_000_000
  }

  /// Awake milliseconds. Does not advance while the device is asleep, which is what makes it the
  /// right measure of a wake WINDOW rather than of elapsed wall time. See the type's docs for why
  /// this is not `CLOCK_MONOTONIC`.
  static func wallMs() -> Double {
    var ts = timespec()
    guard clock_gettime(CLOCK_UPTIME_RAW, &ts) == 0 else { return 0 }
    return Double(ts.tv_sec) * 1000 + Double(ts.tv_nsec) / 1_000_000
  }

  // MARK: - Where the CPU went

  /// The thread groups a window's CPU is split into.
  ///
  /// `cpu_ms_total` said HOW MUCH, and on 2026-09-29 that was 108 s across a backgrounded iPhone's
  /// twenty minutes with nothing able to say whose. The process runs a small, fixed set of
  /// long-lived threads, and their names identify them:
  ///
  /// - `js`   — React Native's JavaScript thread (Hermes runs on it).
  /// - `rust` — every async task in the Rust core, iroh's endpoint included: UniFFI's
  ///            `async_runtime = "tokio"` runs them all on async-compat's single current-thread
  ///            runtime, `async-compat/tokio-1`, plus tokio's blocking pool.
  /// - `otel` — the OpenTelemetry batch processors, i.e. what exporting telemetry itself costs.
  /// - `main` — UIKit, Core Location's delegate callbacks, and the Expo event emitter.
  ///
  /// Everything else, including every thread that exited during the window, is the process total
  /// minus these, reported as `other` — so the groups always sum to `cpu_ms_total`.
  enum ThreadGroup: String, CaseIterable {
    case js, rust, otel, main
  }

  /// The main thread, captured on it. `pthread_main_np` only answers for the calling thread.
  private static var mainThread: pthread_t?

  /// CPU milliseconds each group's LIVE threads have consumed so far.
  static func groupCpuMs() -> [ThreadGroup: Double] {
    var out: [ThreadGroup: Double] = [:]
    var threads: thread_act_array_t?
    var count: mach_msg_type_number_t = 0
    guard task_threads(mach_task_self_, &threads, &count) == KERN_SUCCESS, let threads else {
      return out
    }
    defer {
      for i in 0..<Int(count) { mach_port_deallocate(mach_task_self_, threads[i]) }
      vm_deallocate(
        mach_task_self_, vm_address_t(UInt(bitPattern: threads)),
        vm_size_t(Int(count) * MemoryLayout<thread_t>.stride))
    }
    for i in 0..<Int(count) {
      var info = thread_basic_info()
      var size = mach_msg_type_number_t(
        MemoryLayout<thread_basic_info_data_t>.size / MemoryLayout<integer_t>.size)
      let result = withUnsafeMutablePointer(to: &info) {
        $0.withMemoryRebound(to: integer_t.self, capacity: Int(size)) {
          thread_info(threads[i], thread_flavor_t(THREAD_BASIC_INFO), $0, &size)
        }
      }
      guard result == KERN_SUCCESS, let group = group(of: threads[i]) else { continue }
      let ms =
        Double(info.user_time.seconds + info.system_time.seconds) * 1000
        + Double(info.user_time.microseconds + info.system_time.microseconds) / 1000
      out[group, default: 0] += ms
    }
    return out
  }

  private static func group(of thread: thread_act_t) -> ThreadGroup? {
    guard let pthread = pthread_from_mach_thread_np(thread) else { return nil }
    if let mainThread, pthread_equal(pthread, mainThread) != 0 { return .main }
    var buffer = [CChar](repeating: 0, count: 128)
    guard pthread_getname_np(pthread, &buffer, buffer.count) == 0 else { return nil }
    let name = String(cString: buffer)
    if name.contains("JavaScript") { return .js }
    if name.hasPrefix("async-compat") || name.hasPrefix("tokio") { return .rust }
    if name.hasPrefix("OpenTelemetry") { return .otel }
    return nil
  }

  // MARK: - Recording

  /// Record that the process launched, and whether it launched into the background.
  ///
  /// Called from the app-delegate subscriber, before anything else runs. `jsBoots` is bumped
  /// separately by whoever actually starts React, so `bg_launches` climbing while `js_boots`
  /// tracks it is the signal that a background launch is still paying for the whole bundle.
  static func noteLaunch(background: Bool) {
    // The app-delegate subscriber calls this on the main thread, before anything else runs.
    mainThread = pthread_self()
    backgrounded = background
    if background {
      defaults.set(defaults.integer(forKey: bgLaunches) + 1, forKey: bgLaunches)
      openWindow()
    }
  }

  /// Whether the app is off screen, and therefore whether a window may be open at all.
  ///
  /// This is the difference between an instrument and a number. Core Location delivers while the
  /// app is MOUNTED too — the native runtime runs either way — so `noteWake` opening a window
  /// unconditionally meant a delivery during foreground use started a "background wake" that then
  /// stayed open across map renders and bundle loads until the next ingest closed it. Measured on
  /// the simulator that produced a `cpu_ms_max` of 69 s over a 75 s window: 91% CPU, attributed to
  /// a wake, and almost all of it foreground work.
  ///
  /// `wake.cpu_ms_max` is read against iOS's 48 s exception threshold. A figure contaminated by
  /// foreground CPU does not just overstate — it makes the one comparison the metric exists for
  /// into a lie. Set from the app-delegate subscriber's own lifecycle callbacks rather than read
  /// from `UIApplication.shared`, which may not be touched off the main thread.
  private(set) static var backgrounded = false

  /// The app went off screen. Everything from here until the next foreground is fair to measure.
  static func enterBackground() {
    backgrounded = true
    openWindow()
  }

  /// The app came back. Close the window and stop measuring.
  static func enterForeground() {
    closeWindow()
    backgrounded = false
  }

  /// Record that React Native was started. Deliberately separate from `noteLaunch`: the gap
  /// between the two counts is the entire measurement.
  static func noteJsBoot() {
    defaults.set(defaults.integer(forKey: jsBoots) + 1, forKey: jsBoots)
  }

  /// Record a Core Location wake — a delivery, a fence crossing, a relaunch.
  static func noteWake() {
    defaults.set(defaults.integer(forKey: wakes) + 1, forKey: wakes)
    defaults.set(Date().timeIntervalSince1970 * 1000, forKey: lastWake)
    // Only while off screen. A delivery to a mounted app is not a background wake, and measuring
    // one as though it were is how foreground CPU ends up in `cpu_ms_max` — see `backgrounded`.
    guard backgrounded else { return }
    if !windowOpenInThisProcess { openWindow() }
  }

  /// Whether a window is open AND this process opened it. One left by an earlier process is not
  /// ours to close; `openWindow` replaces it and `closeWindow` discards it.
  private static var windowOpenInThisProcess: Bool {
    defaults.object(forKey: openCpu) != nil
      && defaults.string(forKey: openProcess) == processToken
  }

  /// Drop a window an earlier process left open, counting it. Returns whether there was one.
  @discardableResult
  private static func discardOrphanedWindow() -> Bool {
    guard defaults.object(forKey: openCpu) != nil,
      defaults.string(forKey: openProcess) != processToken
    else { return false }
    bump(windowsOrphaned)
    clearOpenWindow()
    return true
  }

  private static func clearOpenWindow() {
    defaults.removeObject(forKey: openCpu)
    defaults.removeObject(forKey: openWall)
    defaults.removeObject(forKey: openProcess)
    for group in ThreadGroup.allCases {
      defaults.removeObject(forKey: groupOpenPrefix + group.rawValue)
    }
  }

  /// Record a capture that reached neither a node nor a JS sink, and was therefore thrown away.
  ///
  /// Should always be zero. It exists because the alternative — the `sink?.sendEvent(...)` this
  /// replaced — made exactly that failure invisible, and a phone that was moving published nothing
  /// for an hour with no log line, no span and no counter to say why.
  static func noteDroppedCapture() {
    defaults.set(defaults.integer(forKey: dropped) + 1, forKey: dropped)
  }

  /// Record that a receive-side sync ran during a wake, so its cost is attributable.
  static func noteSync() {
    defaults.set(defaults.integer(forKey: syncs) + 1, forKey: syncs)
  }

  // MARK: - Pulls

  /// A pull's in-flight mark, as `openPull` left it.
  struct OpenPull {
    let startedAtMs: Double
    let trigger: String
    let budgetMs: UInt64
  }

  /// Set the in-flight mark. Synchronous, so it is on disk before the pull can be frozen. Returns
  /// the mark's identity for `closePull`.
  static func openPull(trigger: String, budgetMs: UInt64) -> Double {
    let at = Date().timeIntervalSince1970 * 1000
    defaults.set(at, forKey: pullOpenAt)
    defaults.set(trigger, forKey: pullOpenTrigger)
    defaults.set(Int(budgetMs), forKey: pullOpenBudget)
    return at
  }

  /// Clear the in-flight mark at the end of the pull that set it — and only that one. A pull that
  /// hung, was reported stranded, and finally returned must not clear its successor's mark.
  static func closePull(_ mark: Double) {
    guard defaults.double(forKey: pullOpenAt) == mark else { return }
    for key in [pullOpenAt, pullOpenTrigger, pullOpenBudget] { defaults.removeObject(forKey: key) }
  }

  /// Clear the in-flight mark, returning what it held. Called before a pull starts, so a mark
  /// found here belongs to a pull that never returned — the caller reports it and counts it with
  /// `notePullStranded`.
  static func takeOpenPull() -> OpenPull? {
    guard let at = defaults.object(forKey: pullOpenAt) as? Double else { return nil }
    let open = OpenPull(
      startedAtMs: at,
      trigger: defaults.string(forKey: pullOpenTrigger) ?? "unknown",
      budgetMs: UInt64(max(0, defaults.integer(forKey: pullOpenBudget))))
    for key in [pullOpenAt, pullOpenTrigger, pullOpenBudget] { defaults.removeObject(forKey: key) }
    return open
  }

  /// Fold one finished pull into the counters.
  static func notePull(
    elapsedMs: Double, cpuMs: Double?, delivered: Bool, failed: Bool, deadlineHit: Bool,
    overran: Bool
  ) {
    defaults.set(defaults.double(forKey: pullMsTotal) + elapsedMs, forKey: pullMsTotal)
    if elapsedMs > defaults.double(forKey: pullMsMax) { defaults.set(elapsedMs, forKey: pullMsMax) }
    if let cpuMs {
      defaults.set(defaults.double(forKey: pullCpuMsTotal) + cpuMs, forKey: pullCpuMsTotal)
    }
    if delivered { bump(pullDelivered) }
    if failed { bump(pullFailed) }
    if deadlineHit { bump(pullDeadlineHits) }
    if overran { bump(pullOverruns) }
  }

  static func notePullExpired() { bump(pullExpired) }
  static func notePullStranded() { bump(pullStranded) }
  static func notePullNoTime() { bump(pullNoTime) }

  // MARK: - Publish assertions

  /// Identifies this process among the ones that wrote `publishOpen`. A pid alone is reused.
  private static let processToken = "\(getpid())-\(UUID().uuidString)"
  private static let publishLock = NSLock()
  /// The open count left by an earlier process, adopted on first use in this one. Only ever
  /// computed once, so a process reports another's stranded assertions exactly once.
  private static var adoptedStranded: Int?

  /// Fold an earlier process's open assertions into `publishStranded`, once per process. Returns how
  /// many there were, so the caller can say so on a span. Caller holds `publishLock`.
  private static func adoptEarlierProcessLocked() -> Int {
    if let adopted = adoptedStranded { return adopted }
    var stranded = 0
    if defaults.string(forKey: publishOpenProcess) != processToken {
      stranded = max(0, defaults.integer(forKey: publishOpen))
      if stranded > 0 {
        defaults.set(defaults.integer(forKey: publishStranded) + stranded, forKey: publishStranded)
      }
      defaults.set(0, forKey: publishOpen)
      defaults.set(processToken, forKey: publishOpenProcess)
    }
    adoptedStranded = stranded
    return stranded
  }

  /// An assertion was taken. Synchronous, so it is on disk before the work can be frozen or killed.
  /// Returns how many an EARLIER process left open — non-zero at most once per process.
  @discardableResult
  static func openPublish() -> Int {
    publishLock.lock()
    defer { publishLock.unlock() }
    let stranded = adoptEarlierProcessLocked()
    defaults.set(defaults.integer(forKey: publishOpen) + 1, forKey: publishOpen)
    bump(publishBegun)
    if strandedReported { return 0 }
    strandedReported = true
    return stranded
  }
  /// Whether `openPublish` has already handed this process's adopted count to a caller.
  private static var strandedReported = false

  /// An assertion was ended — by the work finishing (`expired: false`) or by iOS's expiration
  /// handler (`expired: true`). Exactly once per `openPublish`.
  static func closePublish(heldMs: Double, expired: Bool) {
    publishLock.lock()
    defer { publishLock.unlock() }
    _ = adoptEarlierProcessLocked()
    defaults.set(max(0, defaults.integer(forKey: publishOpen) - 1), forKey: publishOpen)
    bump(expired ? publishExpired : publishCompleted)
    defaults.set(defaults.double(forKey: publishHeldMsTotal) + heldMs, forKey: publishHeldMsTotal)
    if heldMs > defaults.double(forKey: publishHeldMsMax) {
      defaults.set(heldMs, forKey: publishHeldMsMax)
    }
  }

  static func notePublishPushDeferred() { bump(publishPushDeferred) }

  // MARK: - Native refresh

  private static func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

  /// A request was accepted by `BGTaskScheduler.submit`. It replaces any pending one, so its date is
  /// the one now due.
  static func noteRefreshSubmitted(earliest: Date) {
    bump(refreshSubmitted)
    defaults.set(earliest.timeIntervalSince1970 * 1000, forKey: refreshDueAt)
  }

  /// `submit` threw. `code` is the `BGTaskScheduler.Error` code (1 unavailable, 2 too many pending,
  /// 3 not permitted) or whatever the error carried.
  static func noteRefreshSubmitFailed(code: String) {
    bump(refreshSubmitFailed)
    defaults.set(code, forKey: refreshLastError)
  }

  /// The pending request was withdrawn: sharing was switched off.
  static func noteRefreshCancelled() {
    defaults.removeObject(forKey: refreshDueAt)
  }

  /// iOS launched the handler. Returns how late the run is against the date it was submitted with,
  /// when that date is known (a request submitted by an older build has none).
  @discardableResult
  static func noteRefreshFired() -> Double? {
    bump(refreshFired)
    let now = nowMs()
    defaults.set(now, forKey: refreshLastFiredAt)
    guard let due = defaults.object(forKey: refreshDueAt) as? Double else { return nil }
    defaults.removeObject(forKey: refreshDueAt)
    let delay = max(0, now - due)
    defaults.set(defaults.double(forKey: refreshDelayMsTotal) + delay, forKey: refreshDelayMsTotal)
    if delay > defaults.double(forKey: refreshDelayMsMax) {
      defaults.set(delay, forKey: refreshDelayMsMax)
    }
    return delay
  }

  enum RefreshEnding { case completed, expired, skipped }

  /// How a run that `noteRefreshFired` counted ended. Exactly once per run.
  static func noteRefreshEnded(_ ending: RefreshEnding) {
    switch ending {
    case .completed: bump(refreshCompleted)
    case .expired: bump(refreshExpired)
    case .skipped: bump(refreshSkipped)
    }
  }

  /// What `getPendingTaskRequests` said: whether iOS holds our request, and for when.
  static func noteRefreshOsPending(_ pending: Bool, earliest: Date?) {
    defaults.set(pending, forKey: refreshOsPending)
    if let earliest {
      defaults.set(earliest.timeIntervalSince1970 * 1000, forKey: refreshOsDueAt)
    } else {
      defaults.removeObject(forKey: refreshOsDueAt)
    }
    defaults.set(nowMs(), forKey: refreshOsProbedAt)
  }

  // MARK: - Location-push wakes

  static func notePushUpload(ok: Bool) {
    if !ok { bump(pushUploadFailed) }
  }

  /// Why iOS gave no location-push token (`not_always`, or the error's domain and code), or `nil`
  /// once it has.
  static func notePushRegistration(error: String?) {
    if let error {
      defaults.set(error, forKey: pushRegistrationError)
    } else {
      defaults.removeObject(forKey: pushRegistrationError)
    }
  }

  /// A wake kit was minted (`recipients` friends in each ticket), or minting failed.
  static func noteKitMint(recipients: Int?, error: String?) {
    if let recipients {
      bump(kitMinted)
      defaults.set(nowMs(), forKey: kitMintedAt)
      defaults.set(recipients, forKey: kitRecipients)
      defaults.removeObject(forKey: kitMintError)
    } else {
      bump(kitMintFailed)
      defaults.set(String((error ?? "unknown").prefix(160)), forKey: kitMintError)
    }
  }

  /// iOS's allowance ran out while a mint held it. Anything above zero is a fault: see
  /// `WakeKitMinter`.
  static func noteKitHoldExpired() {
    bump(kitHoldExpired)
  }

  /// The Keychain's answer when the identity was last shared with the extension (0 is success;
  /// -34018 is a build without the App Group).
  static func noteIdentityShare(_ status: Int32) {
    defaults.set(Int(status), forKey: identityShareStatus)
  }

  // MARK: - Silent pushes

  static func noteSilentReceived() {
    bump(silentReceived)
    defaults.set(nowMs(), forKey: silentLastAt)
  }

  /// `reason` is `SilentWake`'s: `completed`, `deadline` or `skipped`.
  static func noteSilentEnded(_ reason: String, hadFix: Bool) {
    switch reason {
    case "completed": bump(silentCompleted)
    case "deadline": bump(silentDeadline)
    default: bump(silentSkipped)
    }
    if hadFix { bump(silentFix) }
  }

  static func noteSilentUpload(ok: Bool) {
    if !ok { bump(silentUploadFailed) }
  }

  /// Why iOS gave no ordinary push token (the error's domain and code), or `nil` once it has.
  static func noteSilentRegistration(error: String?) {
    if let error {
      defaults.set(error, forKey: silentRegistrationError)
    } else {
      defaults.removeObject(forKey: silentRegistrationError)
    }
  }

  /// `silent_*`: the pushes that run the app. A phone with a fresh `silent_token_age_ms` and no
  /// `silent_received` for a day is one iOS has stopped delivering them to (it rations them, and
  /// never delivers to an app its owner force-quit).
  private static func silentSnapshot(into out: inout [String: Any]) {
    for (key, name) in [
      (silentReceived, "silent_received"), (silentCompleted, "silent_completed"),
      (silentDeadline, "silent_deadline"), (silentSkipped, "silent_skipped"),
      (silentFix, "silent_fix"), (silentUploadFailed, "silent_upload_failed"),
    ] {
      out[name] = defaults.integer(forKey: key)
    }
    if let last = defaults.object(forKey: silentLastAt) as? Double {
      out["silent_last_age_ms"] = Int(max(0, nowMs() - last))
    }
    if let at = defaults.object(forKey: silentTokenAt) as? Double, at > 0 {
      out["silent_token_age_ms"] = Int(max(0, nowMs() - at))
    }
    if let error = defaults.string(forKey: silentRegistrationError) {
      out["silent_registration_error"] = error
    }
  }

  /// `push_*` and `kit_*`: whether this phone can be woken at all. `ext_*`: what happened when it
  /// was. A phone with `push_enabled`, a fresh `push_token_age_ms` and a kit on disk that shows no
  /// `ext_begun` is one Apple or iOS is not delivering to.
  private static func pushSnapshot(into out: inout [String: Any]) {
    out["push_upload_failed"] = defaults.integer(forKey: pushUploadFailed)
    out["kit_minted"] = defaults.integer(forKey: kitMinted)
    out["kit_mint_failed"] = defaults.integer(forKey: kitMintFailed)
    out["kit_hold_expired"] = defaults.integer(forKey: kitHoldExpired)
    out["push_enabled"] = PushWake.isEnabled
    if let at = defaults.object(forKey: pushTokenAt) as? Double, at > 0 {
      out["push_token_age_ms"] = Int(max(0, nowMs() - at))
    }
    if let error = defaults.string(forKey: pushRegistrationError) {
      out["push_registration_error"] = error
    }
    if let at = defaults.object(forKey: kitMintedAt) as? Double {
      out["kit_minted_age_ms"] = Int(max(0, nowMs() - at))
      out["kit_recipients"] = defaults.integer(forKey: kitRecipients)
    }
    if let error = defaults.string(forKey: kitMintError) { out["kit_mint_error"] = error }
    if let status = defaults.object(forKey: identityShareStatus) as? Int {
      out["identity_share_status"] = status
    }
    // Where the node's state is, and how it got there (`WakeShared.resolveStateRoot`).
    out["state_root"] = WakeShared.stateRootOutcome
    out["kit_on_disk"] =
      WakeShared.kitFile.map { FileManager.default.fileExists(atPath: $0.path) } ?? false
    WakeExtensionLedger.snapshot(into: &out)
    WidgetLedger.snapshot(into: &out)
    silentSnapshot(into: &out)
  }

  /// The `refresh_*` attributes. `refresh_overdue_ms` is how far past its earliest date the pending
  /// request is: positive and climbing means iOS is holding a request it will not run.
  private static func refreshSnapshot(into out: inout [String: Any]) {
    let now = nowMs()
    for (key, name) in [
      (refreshSubmitted, "refresh_submitted"), (refreshSubmitFailed, "refresh_submit_failed"),
      (refreshFired, "refresh_fired"), (refreshCompleted, "refresh_completed"),
      (refreshExpired, "refresh_expired"), (refreshSkipped, "refresh_skipped"),
    ] {
      out[name] = defaults.integer(forKey: key)
    }
    out["refresh_delay_ms_total"] = Int(defaults.double(forKey: refreshDelayMsTotal))
    out["refresh_delay_ms_max"] = Int(defaults.double(forKey: refreshDelayMsMax))
    out["refresh_registered"] = NativeRefreshTask.isRegistered
    if let due = defaults.object(forKey: refreshDueAt) as? Double {
      out["refresh_pending"] = true
      out["refresh_overdue_ms"] = Int(now - due)
    } else {
      out["refresh_pending"] = false
    }
    if let error = defaults.string(forKey: refreshLastError) {
      out["refresh_last_submit_error"] = error
    }
    if let fired = defaults.object(forKey: refreshLastFiredAt) as? Double {
      out["refresh_last_fired_age_ms"] = Int(now - fired)
    }
    if let probed = defaults.object(forKey: refreshOsProbedAt) as? Double {
      out["refresh_os_pending"] = defaults.bool(forKey: refreshOsPending)
      out["refresh_os_probe_age_ms"] = Int(now - probed)
      if let due = defaults.object(forKey: refreshOsDueAt) as? Double {
        out["refresh_os_overdue_ms"] = Int(now - due)
      }
    }
  }

  private static func bump(_ key: String) {
    defaults.set(defaults.integer(forKey: key) + 1, forKey: key)
  }

  /// Begin timing a window.
  static func openWindow() {
    discardOrphanedWindow()
    defaults.set(processToken, forKey: openProcess)
    defaults.set(cpuMs(), forKey: openCpu)
    defaults.set(wallMs(), forKey: openWall)
    let groups = groupCpuMs()
    for group in ThreadGroup.allCases {
      defaults.set(groups[group] ?? 0, forKey: groupOpenPrefix + group.rawValue)
    }
  }

  /// Close the open window and fold its cost into the totals. Idempotent: a window that was never
  /// opened contributes nothing rather than a garbage reading.
  static func closeWindow() {
    if discardOrphanedWindow() { return }
    guard defaults.object(forKey: openCpu) != nil else { return }
    let cpu = max(0, cpuMs() - defaults.double(forKey: openCpu))
    let wall = max(0, wallMs() - defaults.double(forKey: openWall))
    defaults.removeObject(forKey: openCpu)
    defaults.removeObject(forKey: openWall)
    defaults.removeObject(forKey: openProcess)
    defaults.set(defaults.double(forKey: cpuTotal) + cpu, forKey: cpuTotal)
    defaults.set(defaults.double(forKey: wallTotal) + wall, forKey: wallTotal)
    if cpu > defaults.double(forKey: cpuMax) {
      defaults.set(cpu, forKey: cpuMax)
      defaults.set(wall, forKey: wallAtCpuMax)
    }
    // Clamped at zero per group: a thread that exited during the window takes its CPU out of the
    // live sum, and that time is then correctly reported under `other` rather than as a negative.
    let groups = groupCpuMs()
    for group in ThreadGroup.allCases {
      let opened = groupOpenPrefix + group.rawValue
      let delta = max(0, (groups[group] ?? 0) - defaults.double(forKey: opened))
      defaults.removeObject(forKey: opened)
      let total = groupTotalPrefix + group.rawValue
      defaults.set(defaults.double(forKey: total) + delta, forKey: total)
    }
  }

  // MARK: - Reading

  /// What accumulated since the last reset. Read-only on purpose — see `reset()`.
  static var snapshot: [String: Any] {
    var out: [String: Any] = [
      "wakes": defaults.integer(forKey: wakes),
      "bg_launches": defaults.integer(forKey: bgLaunches),
      "js_boots": defaults.integer(forKey: jsBoots),
      "syncs": defaults.integer(forKey: syncs),
      // Always expected to be 0. Anything else means captures are being discarded.
      "dropped_captures": defaults.integer(forKey: dropped),
      "cpu_ms_total": Int(defaults.double(forKey: cpuTotal)),
      "cpu_ms_max": Int(defaults.double(forKey: cpuMax)),
      "wall_ms_total": Int(defaults.double(forKey: wallTotal)),
      // A window still open right now: a wake in progress, or — the interesting case — one that
      // was never closed because the process was frozen or killed inside it.
      "window_open": defaults.object(forKey: openCpu) != nil,
      "windows_orphaned": defaults.integer(forKey: windowsOrphaned),
    ]
    if let last = defaults.object(forKey: lastWake) as? Double {
      out["last_wake_age_ms"] = Int(Date().timeIntervalSince1970 * 1000 - last)
    }
    out["wall_ms_at_cpu_max"] = Int(defaults.double(forKey: wallAtCpuMax))
    // `cpu_ms_js` / `_rust` / `_otel` / `_main`, and `_other` as the remainder, so they sum to
    // `cpu_ms_total`. Floored at zero: the groups are sampled a moment after the process total.
    var attributed = 0.0
    for group in ThreadGroup.allCases {
      let ms = defaults.double(forKey: groupTotalPrefix + group.rawValue)
      attributed += ms
      out["cpu_ms_\(group.rawValue)"] = Int(ms)
    }
    out["cpu_ms_other"] = Int(max(0, defaults.double(forKey: cpuTotal) - attributed))
    // `pull_*`: see the keys above. `pull_open` with a large `pull_open_age_ms` is a pull that is
    // stranded right now and has not yet been found by the next one.
    out["pull_ms_total"] = Int(defaults.double(forKey: pullMsTotal))
    out["pull_ms_max"] = Int(defaults.double(forKey: pullMsMax))
    out["pull_cpu_ms_total"] = Int(defaults.double(forKey: pullCpuMsTotal))
    for (key, name) in [
      (pullDelivered, "pull_delivered"), (pullFailed, "pull_failed"),
      (pullDeadlineHits, "pull_deadline_hits"), (pullOverruns, "pull_overruns"),
      (pullExpired, "pull_expired"), (pullStranded, "pull_stranded"), (pullNoTime, "pull_no_time"),
    ] {
      out[name] = defaults.integer(forKey: key)
    }
    // `publish_*`: see the keys above. Between two resets `publish_begun` is `publish_completed` +
    // `publish_expired` + `publish_stranded`, give or take what was open (`publish_open`) at
    // either end. `publish_held_ms_max` is read against the ~30 s iOS grants an assertion.
    publishLock.lock()
    _ = adoptEarlierProcessLocked()
    publishLock.unlock()
    for (key, name) in [
      (publishBegun, "publish_begun"), (publishCompleted, "publish_completed"),
      (publishExpired, "publish_expired"), (publishStranded, "publish_stranded"),
      (publishPushDeferred, "publish_push_deferred"), (publishOpen, "publish_open"),
    ] {
      out[name] = defaults.integer(forKey: key)
    }
    out["publish_held_ms_total"] = Int(defaults.double(forKey: publishHeldMsTotal))
    out["publish_held_ms_max"] = Int(defaults.double(forKey: publishHeldMsMax))
    refreshSnapshot(into: &out)
    pushSnapshot(into: &out)
    if let at = defaults.object(forKey: pullOpenAt) as? Double {
      out["pull_open"] = true
      out["pull_open_age_ms"] = Int(Date().timeIntervalSince1970 * 1000 - at)
    } else {
      out["pull_open"] = false
    }
    return out
  }

  /// Clear the counters.
  ///
  /// Split from `snapshot` deliberately. A combined take-and-reset looks tidier and is wrong: a
  /// `foreground` health record and a `refresh` one landing in the same minute would each take
  /// half the counts and neither would be a true reading. The caller that OWNS the reporting
  /// cadence resets; everything else reads.
  static func reset() {
    let groups = ThreadGroup.allCases.map { groupTotalPrefix + $0.rawValue }
    let pulls = [
      pullMsTotal, pullMsMax, pullCpuMsTotal, pullDelivered, pullFailed, pullDeadlineHits,
      pullOverruns, pullExpired, pullStranded, pullNoTime,
    ]
    let publishes = [
      publishBegun, publishCompleted, publishExpired, publishStranded, publishPushDeferred,
      publishHeldMsTotal, publishHeldMsMax,
    ]
    let refreshes = [
      refreshSubmitted, refreshSubmitFailed, refreshFired, refreshCompleted, refreshExpired,
      refreshSkipped, refreshDelayMsTotal, refreshDelayMsMax,
    ]
    let pushes = [
      pushUploadFailed, kitMinted, kitMintFailed, kitHoldExpired, silentReceived, silentCompleted,
      silentDeadline, silentSkipped, silentFix, silentUploadFailed,
    ]
    WakeExtensionLedger.reset()
    WidgetLedger.reset()
    for key in [
      wakes, bgLaunches, jsBoots, cpuTotal, cpuMax, wallTotal, wallAtCpuMax, syncs, dropped,
      windowsOrphaned,
    ]
      + groups + pulls + publishes + refreshes + pushes
    {
      defaults.removeObject(forKey: key)
    }
  }
}
