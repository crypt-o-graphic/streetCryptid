import CoreLocation
import Foundation
import UIKit

/// Location pushes on a timer, from a service that knows nothing about this phone but its token.
///
/// ## Why it exists
///
/// iOS stops running a parked app and then decides for itself when, if ever, to run it again. The
/// ways back are movement iOS notices (`BackgroundLocationRuntime`'s fences, visits and significant
/// changes) and `NativeRefreshTask`, which in the week to 2026-12-03 gave eleven iPhones about
/// sixty wakes between them. In the week to 2026-12-19 every one of twelve iPhones had gaps of
/// more than two hours, the longest between 14 and 89 hours. A push is the one wake that comes
/// from outside the phone.
///
/// ## What a push runs
///
/// Not this app (the silent pushes that do run it are `SilentWake`'s, on a slower clock). A location push starts the Location Push Service Extension
/// (`extension/LocationPushService.swift`), a separate small process that takes one position and
/// publishes it from the wake kit this app left behind (`rust/src/wake_kit.rs`,
/// `WakeKitMinter` below). The app stays suspended. This file is the app's half: asking iOS for
/// the location-push token, giving it to the wake service, and keeping what the extension needs
/// (the kit, the identity, the on/off switch) where it can read them (`WakeShared`).
///
/// ## What it gives away, and what it does not
///
/// On unless its owner turns it off (Settings → Repeaters), and only once the phone shares in the
/// background with Always authorization, which iOS requires for location pushes. The token goes
/// to the wake service (`wake/`), which keeps it with the day it was last refreshed and nothing
/// else. Every phone in a wake group gets the same empty message at the same time, on a clock, so
/// a push says nothing about anyone's movements or friends. The service never sees a trail, a
/// friend or an endpoint id, and the trail stash never sees a token.
///
/// Main thread only, except `configure`.
enum PushWake {
  private static let enabledKey = "sc.wake.enabled"
  private static let urlKey = "sc.wake.url"
  private static let pskKey = "sc.wake.psk"
  /// The token the service last accepted, where it went, and when. Kept to know when to renew, and
  /// to be able to name the token when the owner opts out.
  private static let tokenKey = "sc.wake.token"
  private static let tokenUrlKey = "sc.wake.token_url"
  private static let tokenAtKey = "sc.wake.token_at_ms"

  /// The service forgets a token nobody has refreshed for 30 days.
  static let renewAfter: TimeInterval = 7 * 24 * 60 * 60

  private static let defaults = UserDefaults.standard
  private static var uploading = false
  /// Created on main at first use; iOS answers `startMonitoringLocationPushes` through it.
  private static let manager = CLLocationManager()

  static var isEnabled: Bool { defaults.bool(forKey: enabledKey) }
  /// Where tokens of either kind are sent.
  static var serviceUrl: String { defaults.string(forKey: urlKey) ?? "" }

  // MARK: - Opting in and out

  /// What JS decided: whether this phone asks for wakes, and from where. Remembered, so a launch
  /// with no JS keeps the token fresh. Safe from any thread.
  static func configure(enabled: Bool, url: String, psk: String) {
    DispatchQueue.main.async {
      let on = enabled && !url.isEmpty
      let was = isEnabled
      if on {
        defaults.set(url, forKey: urlKey)
        defaults.set(psk, forKey: pskKey)
      }
      defaults.set(on, forKey: enabledKey)
      // The extension's own switch: a push that arrives after this does nothing.
      WakeShared.defaults?.set(on, forKey: WakeShared.enabledKey)
      if on {
        register()
        WakeKitMinter.request()
      } else {
        WakeKitMinter.discard()
        KeychainDeviceSecrets.shared.shareWithExtension(false)
        if was || defaults.string(forKey: tokenKey) != nil {
          // Told to iOS first: from here Apple answers "unregistered" for the token, so the
          // service drops it at its next round even if the removal below never arrives.
          manager.stopMonitoringLocationPushes()
          removeToken()
        }
        SilentWake.unregister()
      }
    }
  }

  /// Ask iOS for the current tokens (the location-push one here, the ordinary one through
  /// `SilentWake`) and make sure the extension has what it needs. Asked on every launch and
  /// foreground, because a token can change. Shows no prompt.
  static func register() {
    dispatchPrecondition(condition: .onQueue(.main))
    guard ProtectedDataGate.isAvailable else { return }
    WakeShared.defaults?.set(isEnabled, forKey: WakeShared.enabledKey)
    guard isEnabled else {
      if defaults.string(forKey: tokenKey) != nil { removeToken() }  // an opt-out that did not get through
      SilentWake.retryRemoval()
      return
    }
    // Not sharing yet, or no longer: no new token, and one already there is left to expire.
    guard BackgroundLocationRuntime.wasArmed else { return }
    // Before the Always check below: a silent push needs no location authorization to arrive.
    SilentWake.register()
    KeychainDeviceSecrets.shared.shareWithExtension(true)
    // iOS delivers location pushes only to an app allowed to use location at any time.
    guard manager.authorizationStatus == .authorizedAlways else {
      return BackgroundWakeLedger.notePushRegistration(error: "not_always")
    }
    manager.startMonitoringLocationPushes { token, error in
      DispatchQueue.main.async {
        if let token {
          didRegister(token)
        } else {
          didFailToRegister(error)
        }
      }
    }
  }

  private static func didRegister(_ deviceToken: Data) {
    dispatchPrecondition(condition: .onQueue(.main))
    guard isEnabled, BackgroundLocationRuntime.wasArmed else { return }
    BackgroundWakeLedger.notePushRegistration(error: nil)
    let token = deviceToken.map { String(format: "%02x", $0) }.joined()
    let url = serviceUrl
    let age = Date().timeIntervalSince1970 - defaults.double(forKey: tokenAtKey) / 1000
    let current =
      defaults.string(forKey: tokenKey) == token && defaults.string(forKey: tokenUrlKey) == url
      && age >= 0 && age < renewAfter
    guard !current, !uploading else { return }
    uploading = true
    send("PUT", "/v1/token", token: token, kind: "location", to: url) { ok in
      uploading = false
      BackgroundWakeLedger.notePushUpload(ok: ok)
      guard ok else { return }  // the next launch, foreground or wake tries again
      defaults.set(token, forKey: tokenKey)
      defaults.set(url, forKey: tokenUrlKey)
      defaults.set(Date().timeIntervalSince1970 * 1000, forKey: tokenAtKey)
      if !isEnabled { removeToken() }  // switched off while this was on its way
    }
  }

  /// No token. A missing `com.apple.developer.location.push` entitlement ends here.
  private static func didFailToRegister(_ error: Error?) {
    let ns = error as NSError?
    BackgroundWakeLedger.notePushRegistration(
      error: ns.map { "\($0.domain):\($0.code)" } ?? "no_token")
    NSLog(
      "[iroh-location] location push registration failed: \(error?.localizedDescription ?? "no token")")
  }

  private static func removeToken() {
    guard let token = defaults.string(forKey: tokenKey),
      let url = defaults.string(forKey: tokenUrlKey)
    else { return }
    send("POST", "/v1/token/remove", token: token, to: url) { ok in
      // Kept on failure, so the next launch can ask again. Left alone if switched back on.
      guard ok, !isEnabled else { return }
      for key in [tokenKey, tokenUrlKey, tokenAtKey] { defaults.removeObject(forKey: key) }
    }
  }

  /// One request, with no cookies, cache or identifier of ours. `done` runs on main. `kind` says
  /// which push a token being registered is for (`location` or `background`); a removal names
  /// the token alone.
  static func send(
    _ method: String, _ path: String, token: String, kind: String? = nil, to base: String,
    done: @escaping (Bool) -> Void
  ) {
    guard let url = URL(string: base + path) else { return done(false) }
    var request = URLRequest(url: url, timeoutInterval: 15)
    request.httpMethod = method
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if let psk = defaults.string(forKey: pskKey), !psk.isEmpty {
      request.setValue("Bearer \(psk)", forHTTPHeaderField: "Authorization")
    }
    var body = ["token": token]
    if let kind { body["kind"] = kind }
    request.httpBody = try? JSONSerialization.data(withJSONObject: body)

    // A token often arrives on a background launch, which iOS may suspend at any moment.
    var assertion = UIBackgroundTaskIdentifier.invalid
    let finish: (Bool) -> Void = { ok in
      done(ok)
      if assertion != .invalid { UIApplication.shared.endBackgroundTask(assertion) }
      assertion = .invalid
    }
    let session = URLSession(configuration: .ephemeral)
    let task = session.dataTask(with: request) { _, response, error in
      let status = (response as? HTTPURLResponse)?.statusCode ?? 0
      // The error's own text can carry the URL but never the body, so never the token.
      if let error { NSLog("[iroh-location] wake service: \(error.localizedDescription)") }
      DispatchQueue.main.async { finish((200..<300).contains(status)) }
    }
    assertion = UIApplication.shared.beginBackgroundTask(withName: "sc.push-token") {
      task.cancel()
      if assertion != .invalid { UIApplication.shared.endBackgroundTask(assertion) }
      assertion = .invalid
    }
    task.resume()
    session.finishTasksAndInvalidate()
  }
}

/// Leaves a wake kit behind for the extension, once per burst of publishes.
///
/// Every publish deletes the kit before it derives its own keys (`wake_kit.rs`, rule 1), so a kit
/// has to be minted again after the last publish of a wake, not the first: a phone that seals
/// `live`, `live`, `parked` and is suspended must be left holding a kit. So every place a publish
/// ends asks here, requests within a second and a half become one mint, and the wait and the mint
/// run under a background task of their own.
///
/// ## It must not keep the app awake
///
/// "Every place a publish ends" includes every fix the gate refuses, and those can arrive once a
/// second for as long as iOS cares to deliver them. Each used to extend the wait, so the task was
/// held without a gap until iOS's allowance ran out, and iOS ends a process that has background
/// tasks open then. On 2026-12-21 an iPhone in the air was relaunched 28 times in 28 minutes, nearly
/// every process ending 30 s after it began; the same day a phone without this code took the same
/// refused fixes in bursts of ten seconds, suspended in between, in one process. So:
///
/// - A refused fix leaves the kit where it was, and with a kit on disk there is nothing to hold the
///   app awake for (`isDue`). Its age and its spent tickets are looked at now and then.
/// - A mint that left no kit (nobody to seal for) is not tried again for `retrySeconds`.
/// - One hold lasts `maxHoldSeconds` at most, whatever keeps arriving.
/// - With little of iOS's allowance left it mints at once and lets go, without the wait.
///
/// Minting when a good kit is already there costs two file reads (`refreshWakeKit`).
enum WakeKitMinter {
  private static let settleNanos: UInt64 = 1_500_000_000
  /// The longest one background task here is kept for more requests to settle.
  static let maxHoldSeconds: TimeInterval = 5
  /// What must be left of iOS's allowance for the wait. iOS calls expiry handlers with four or five
  /// seconds still on the clock.
  static let settleRemainingSeconds: TimeInterval = 8
  /// How often a kit that is on disk is looked at for its age and its spent tickets.
  static let recheckSeconds: TimeInterval = 10 * 60
  /// How soon to try again after a mint that left nothing on disk.
  static let retrySeconds: TimeInterval = 60

  // Main only.
  private static var running = false
  private static var again = false
  /// When the last mint here finished, and whether there was a kit afterwards.
  private static var last: (at: Date, leftKit: Bool)?

  private static var kitOnDisk: Bool {
    WakeShared.kitFile.map { FileManager.default.fileExists(atPath: $0.path) } ?? false
  }

  /// Whether a request is worth a background task. `sinceLast` is how long ago this process last
  /// minted or looked, `nil` if it has not, and `leftKit` whether there was a kit afterwards.
  static func isDue(kitOnDisk: Bool, sinceLast: TimeInterval?, leftKit: Bool) -> Bool {
    // A clock set back must not stop the checks.
    guard let sinceLast, sinceLast >= 0 else { return true }
    if kitOnDisk { return sinceLast >= recheckSeconds }
    // Missing after a mint that worked: something was published since.
    return leftKit || sinceLast >= retrySeconds
  }

  /// Safe from any thread.
  static func request() {
    DispatchQueue.main.async {
      guard ProtectedDataGate.isAvailable else { return }
      guard PushWake.isEnabled, BackgroundLocationRuntime.wasArmed else { return }
      if running {
        again = true
        return
      }
      let sinceLast = last.map { Date().timeIntervalSince($0.at) }
      guard isDue(kitOnDisk: kitOnDisk, sinceLast: sinceLast, leftKit: last?.leftKit ?? false)
      else { return }
      hold()
    }
  }

  /// One background task, let go once: after an expiry the loop in `hold` is still unwinding, and
  /// must not clear `running` under a hold that began since. Main only.
  private final class Hold {
    let began = Date()
    var task = UIBackgroundTaskIdentifier.invalid
    private(set) var ended = false

    func end() {
      guard !ended else { return }
      ended = true
      WakeKitMinter.running = false
      if task != .invalid { UIApplication.shared.endBackgroundTask(task) }
      task = .invalid
    }
  }

  /// Settle and mint under one background task. Main only.
  private static func hold() {
    running = true
    let hold = Hold()
    hold.task = UIApplication.shared.beginBackgroundTask(withName: "sc.wake-kit") {
      BackgroundWakeLedger.noteKitHoldExpired()
      hold.end()
    }
    // Read once the task is held: before that iOS reports what is left without one.
    let settles = UIApplication.shared.backgroundTimeRemaining >= settleRemainingSeconds
    Task {
      var more = true
      while more {
        await MainActor.run { again = false }
        if settles { try? await Task.sleep(nanoseconds: settleNanos) }
        let left = await mint()
        more = await MainActor.run {
          last = (Date(), left)
          // Only a publish since that mint is worth another: one that took the kit away again.
          return settles && again && left && !kitOnDisk && !hold.ended
            && Date().timeIntervalSince(hold.began) < maxHoldSeconds
        }
      }
      await MainActor.run { hold.end() }
    }
  }

  /// Whether there was a kit to spend afterwards.
  private static func mint() async -> Bool {
    // Whatever node the process has: the app's and the background runtime's are the same one.
    guard let node = nodeHost().current() else { return false }
    do {
      let status = try await node.refreshWakeKit()
      if status.minted {
        BackgroundWakeLedger.noteKitMint(recipients: Int(status.recipients), error: nil)
      }
      return status.tickets > 0
    } catch {
      BackgroundWakeLedger.noteKitMint(recipients: nil, error: error.localizedDescription)
      return false
    }
  }

  /// Sharing stopped, or wakes were switched off: the extension must find nothing to send.
  /// Safe from any thread.
  static func discard() {
    if let node = nodeHost().current() {
      Task { try? await node.discardWakeKit() }
    } else if let kit = WakeShared.kitFile {
      try? FileManager.default.removeItem(at: kit)
    }
  }
}
