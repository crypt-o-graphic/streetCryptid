import BackgroundTasks
import Foundation

/// A `BGProcessingTask` that wakes this app to publish, with no JavaScript involved.
///
/// ## Why it exists
///
/// A parked iPhone has very few ways to run at all. The coarse stream of the `stopped` state keeps
/// the process alive for roughly an hour after it settles; significant-location-change wants about
/// half a kilometre of movement; the stop fence wants the owner to leave. Measured on 2026-09-04,
/// what filled the rest of a night — the backfills at +93 min and +8 h — was the JS periodic
/// refresh, i.e. `BGTaskScheduler` firing `expo-background-task`.
///
/// `8abb3b1` stopped booting React on background launches and, with it, retired that refresh on
/// iOS, because servicing it meant loading the whole bundle to run a heartbeat. The heartbeat is
/// native now, so the wake is too: this is the same OS scheduling, serviced by
/// `BackgroundLocationRuntime` directly. Without it a parked phone published nothing between the
/// coarse stream dying and its owner next moving half a kilometre.
///
/// ## Registration is load-bearing, and so is the Info.plist entry
///
/// `BGTaskScheduler` requires every handler to be registered before the app finishes launching,
/// which is why `IrohBackgroundAppDelegateSubscriber` calls `register()` from
/// `willFinishLaunching`. It also raises on an identifier missing from
/// `BGTaskSchedulerPermittedIdentifiers`, so `register()` checks the plist first and does nothing
/// rather than crash a build whose config lacks it. `app.json` declares it.
enum NativeRefreshTask {
  static let identifier = "com.unrealjune.streetcryptid.native-refresh"

  /// 15 minutes is the floor iOS honours; it runs the task later, and often much later, as it sees
  /// fit. The request is only ever "not before".
  private static let earliestInterval: TimeInterval = 15 * 60

  private static let lock = NSLock()
  private static var registered = false
  private static var reporter: ((_ reason: String, _ detail: String?) -> Void)?

  /// Whether `register()` succeeded in this process. Reported as `wake.refresh_registered`.
  static var isRegistered: Bool {
    lock.lock()
    defer { lock.unlock() }
    return registered
  }

  /// Where `location.runtime{event=refresh}` goes. Set by `BackgroundLocationRuntime` once it
  /// exists; the runtime is built on main by the launch bootstrap, and this type must not be the
  /// first to touch `.shared` from a background queue. Until it is set, the ledger still counts.
  static func setReporter(_ report: @escaping (_ reason: String, _ detail: String?) -> Void) {
    lock.lock()
    reporter = report
    lock.unlock()
  }

  /// Longest a run's ending waits for main to build its event. The task is completed after it either
  /// way: a stalled main thread must never hold a `BGTask` open past its expiry.
  private static let reportWait: DispatchTimeInterval = .seconds(2)

  /// Emit on main, where every `location.runtime` snapshot is read (as the pulse does), waiting at
  /// most `reportWait` when called from elsewhere. Returns once it is recorded or the wait is over.
  private static func report(_ reason: String, _ detail: String?) {
    lock.lock()
    let report = reporter
    lock.unlock()
    guard let report else { return }
    if Thread.isMainThread {
      report(reason, detail)
      return
    }
    let done = DispatchSemaphore(value: 0)
    DispatchQueue.main.async {
      report(reason, detail)
      done.signal()
    }
    _ = done.wait(timeout: .now() + reportWait)
  }

  /// Register the launch handler. Idempotent; call from `willFinishLaunching` on every launch.
  static func register() {
    lock.lock()
    defer { lock.unlock() }
    guard !registered else { return }
    let permitted =
      (Bundle.main.object(forInfoDictionaryKey: "BGTaskSchedulerPermittedIdentifiers") as? [String])
      ?? []
    guard permitted.contains(identifier) else {
      NSLog("[iroh-location] refresh task not permitted by Info.plist; parked backfill is off")
      return
    }
    registered = BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: nil) {
      task in
      handle(task)
    }
  }

  /// Ask for the next wake. Cheap to repeat: a pending request for the same identifier is replaced.
  static func schedule() {
    lock.lock()
    let ok = registered
    lock.unlock()
    guard ok, BackgroundLocationRuntime.wasArmed else { return }
    let request = BGProcessingTaskRequest(identifier: identifier)
    // A heartbeat that cannot reach the network publishes into the local replica and waits for
    // the next wake to push, so a run without connectivity is mostly wasted budget.
    request.requiresNetworkConnectivity = true
    request.requiresExternalPower = false
    let earliest = Date(timeIntervalSinceNow: earliestInterval)
    request.earliestBeginDate = earliest
    do {
      try BGTaskScheduler.shared.submit(request)
      BackgroundWakeLedger.noteRefreshSubmitted(earliest: earliest)
    } catch {
      let ns = error as NSError
      let code = ns.domain == BGTaskScheduler.errorDomain ? "\(ns.code)" : "\(ns.domain):\(ns.code)"
      BackgroundWakeLedger.noteRefreshSubmitFailed(code: code)
      report("submit_failed", "code=\(code)")
      NSLog("[iroh-location] refresh task not scheduled: \(error.localizedDescription)")
    }
  }

  /// Ask iOS whether it holds our request, and record the answer for the next `device.health`.
  /// Our own bookkeeping (`refresh_pending`) says what we submitted; this says what iOS kept.
  static func probePending() {
    BGTaskScheduler.shared.getPendingTaskRequests { requests in
      let ours = requests.first { $0.identifier == identifier }
      BackgroundWakeLedger.noteRefreshOsPending(ours != nil, earliest: ours?.earliestBeginDate)
    }
  }

  /// Ask for a wake only if none is pending.
  ///
  /// For a publish that sealed and could not push (`PublishAssertion`): the envelope is in the
  /// replica, and a phone that has just parked gives Core Location no reason to wake it again, so
  /// the refresh is the next chance to send it — a refresh heartbeat finds a slot due and pushes the
  /// whole namespace. Not `schedule()`, because replacing a pending request moves its earliest date
  /// out by another fifteen minutes; a request already waiting is the sooner chance.
  static func ensureScheduled() {
    lock.lock()
    let ok = registered
    lock.unlock()
    guard ok else { return }
    BGTaskScheduler.shared.getPendingTaskRequests { requests in
      let ours = requests.first { $0.identifier == identifier }
      BackgroundWakeLedger.noteRefreshOsPending(ours != nil, earliest: ours?.earliestBeginDate)
      guard ours == nil else { return }
      schedule()
    }
  }

  /// Withdraw any pending request — sharing was switched off.
  static func cancel() {
    BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
    BackgroundWakeLedger.noteRefreshCancelled()
  }

  private static func handle(_ task: BGTask) {
    // Before `schedule()` below, which overwrites the due date this run is measured against.
    let delayMs = BackgroundWakeLedger.noteRefreshFired()
    let started = Date()
    // Next one first: a run that the OS expires half-way must still leave a request behind, or the
    // chain ends with it.
    schedule()
    let completion = Completion(task, delayMs: delayMs, started: started)
    guard BackgroundLocationRuntime.wasArmed else {
      completion.finish(.skipped, why: "unarmed")
      return
    }
    let work = Task {
      // This may be the first time the process has run since the phone was unlocked after a
      // reboot: finish the launch that has been waiting for it, which starts the runtime. Still
      // locked, there is nothing to do but leave the next request (above) behind.
      let unlocked = await MainActor.run { () -> Bool in
        ProtectedDataGate.poll(via: "refresh")
        return ProtectedDataGate.isAvailable && !ProtectedDataGate.isDeferring
      }
      guard unlocked else {
        completion.finish(.skipped, why: "locked")
        return
      }
      await BackgroundLocationRuntime.shared.serviceRefresh()
      completion.finish(.completed)
    }
    task.expirationHandler = {
      work.cancel()
      completion.finish(.expired)
    }
  }

  /// `setTaskCompleted` exactly once, whichever of the work and the expiry gets there first, after
  /// counting how the run ended and reporting it.
  ///
  /// One `location.runtime{event=refresh}` per run, at its end: `reason` is `completed`, `expired`
  /// or `skipped`; `detail` has `delay_ms` (how late against `earliestBeginDate`) and `ran_ms`. A
  /// run that the process did not survive emits nothing, and shows as `wake.refresh_fired` above
  /// the sum of the three endings.
  private final class Completion {
    private let task: BGTask
    private let delayMs: Double?
    private let started: Date
    private let lock = NSLock()
    private var done = false

    init(_ task: BGTask, delayMs: Double?, started: Date) {
      self.task = task
      self.delayMs = delayMs
      self.started = started
    }

    func finish(_ ending: BackgroundWakeLedger.RefreshEnding, why: String? = nil) {
      lock.lock()
      let first = !done
      done = true
      lock.unlock()
      guard first else { return }
      BackgroundWakeLedger.noteRefreshEnded(ending)
      let reason: String
      switch ending {
      case .completed: reason = "completed"
      case .expired: reason = "expired"
      case .skipped: reason = "skipped"
      }
      var detail = "ran_ms=\(Int(Date().timeIntervalSince(started) * 1000))"
      if let delayMs { detail += " delay_ms=\(Int(delayMs))" }
      if let why { detail += " why=\(why)" }
      // Report, then complete: once `setTaskCompleted` returns iOS may suspend us at once. An
      // expiry completes first — iOS is already waiting on it — and reports after.
      if ending == .expired {
        task.setTaskCompleted(success: false)
        NativeRefreshTask.report(reason, detail)
      } else {
        NativeRefreshTask.report(reason, detail)
        task.setTaskCompleted(success: true)
      }
    }
  }
}
