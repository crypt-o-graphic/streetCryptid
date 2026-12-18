import CoreLocation
import Foundation
import UIKit

/// Silent pushes on a timer, from a service that knows nothing about this phone but its token.
///
/// ## Why it exists
///
/// iOS stops running a parked app and then decides for itself when, if ever, to run it again. The
/// ways back are movement iOS notices (`BackgroundLocationRuntime`'s fences, visits and significant
/// changes) and `NativeRefreshTask`, which in the week to 2026-12-03 gave eleven iPhones about
/// sixty wakes between them. On 2026-12-15 four sharing iPhones had been silent for between 18
/// hours and two days. A push is the one wake that comes from outside the phone.
///
/// ## What it gives away, and what it does not
///
/// On unless its owner turns it off (Settings → Repeaters), and only once the phone shares in the
/// background: without that a wake can do nothing, so the token is not collected. The token goes to
/// the wake service (`wake/`), which keeps it with the day it was last refreshed and nothing else.
/// Every phone in a wake group gets the same empty message at the same time, on a clock, so a push
/// says nothing about anyone's movements or friends. The service never sees a trail, a friend or an
/// endpoint id, and the trail stash never sees a token.
///
/// ## What one wake does
///
/// Takes ONE fresh position first, then publishes and pulls (`BackgroundLocationRuntime
/// .servicePush`). Without the position a wake would repeat the last thing the phone knew, which is
/// the problem it is meant to fix: an iPhone that left home unnoticed would say "parked here" at
/// home with a new time on it.
///
/// iOS gives a wake about thirty seconds and judges later ones by how it was used, so the
/// completion handler is always called, once, by `deadlineSeconds`. Work still running then is
/// covered by its own background assertions.
///
/// A push cannot reach an app its owner force-quit, or a phone that is off. iOS also drops pushes
/// when it thinks an app has had enough.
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
  private static let renewAfter: TimeInterval = 7 * 24 * 60 * 60
  private static let fixTimeoutSeconds: TimeInterval = 10
  private static let deadlineSeconds: TimeInterval = 25

  private static let defaults = UserDefaults.standard
  private static var uploading = false
  /// When the wake being serviced began. A time and not a flag: work that never returns must not turn
  /// away every later wake for the life of the process.
  private static var handlingSince: Date?
  private static let handlingMaxSeconds: TimeInterval = 5 * 60

  static var isEnabled: Bool { defaults.bool(forKey: enabledKey) }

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
      if on {
        register()
      } else if was || defaults.string(forKey: tokenKey) != nil {
        // Told to iOS first: from here Apple answers "unregistered" for the token, so the service
        // drops it at its next round even if the removal below never arrives.
        UIApplication.shared.unregisterForRemoteNotifications()
        removeToken()
      }
    }
  }

  /// Ask iOS for the current token, which comes back through `didRegister`. Apple says to ask on
  /// every launch, because a token can change. Shows no prompt: only visible notifications need
  /// permission.
  static func register() {
    dispatchPrecondition(condition: .onQueue(.main))
    guard ProtectedDataGate.isAvailable else { return }
    if isEnabled {
      // Not sharing yet, or no longer: no new token, and one already there is left to expire.
      guard BackgroundLocationRuntime.wasArmed else { return }
      UIApplication.shared.registerForRemoteNotifications()
    } else if defaults.string(forKey: tokenKey) != nil {
      removeToken()  // an opt-out whose request did not get through
    }
  }

  static func didRegister(_ deviceToken: Data) {
    dispatchPrecondition(condition: .onQueue(.main))
    guard isEnabled, BackgroundLocationRuntime.wasArmed else { return }
    BackgroundWakeLedger.notePushRegistration(error: nil)
    let token = deviceToken.map { String(format: "%02x", $0) }.joined()
    let url = defaults.string(forKey: urlKey) ?? ""
    let age = Date().timeIntervalSince1970 - defaults.double(forKey: tokenAtKey) / 1000
    let current =
      defaults.string(forKey: tokenKey) == token && defaults.string(forKey: tokenUrlKey) == url
      && age >= 0 && age < renewAfter
    guard !current, !uploading else { return }
    uploading = true
    send("PUT", "/v1/token", token: token, to: url) { ok in
      uploading = false
      BackgroundWakeLedger.notePushUpload(ok: ok)
      guard ok else { return }  // the next launch, foreground or wake tries again
      defaults.set(token, forKey: tokenKey)
      defaults.set(url, forKey: tokenUrlKey)
      defaults.set(Date().timeIntervalSince1970 * 1000, forKey: tokenAtKey)
      if !isEnabled { removeToken() }  // switched off while this was on its way
    }
  }

  static func didFailToRegister(_ error: Error) {
    let ns = error as NSError
    BackgroundWakeLedger.notePushRegistration(error: "\(ns.domain):\(ns.code)")
    NSLog("[iroh-location] push registration failed: \(error.localizedDescription)")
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

  /// One request, with no cookies, cache or identifier of ours. `done` runs on main.
  private static func send(
    _ method: String, _ path: String, token: String, to base: String,
    done: @escaping (Bool) -> Void
  ) {
    guard let url = URL(string: base + path) else { return done(false) }
    var request = URLRequest(url: url, timeoutInterval: 15)
    request.httpMethod = method
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if let psk = defaults.string(forKey: pskKey), !psk.isEmpty {
      request.setValue("Bearer \(psk)", forHTTPHeaderField: "Authorization")
    }
    request.httpBody = try? JSONSerialization.data(withJSONObject: ["token": token])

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

  // MARK: - A wake

  static func handle(completion: @escaping (UIBackgroundFetchResult) -> Void) {
    dispatchPrecondition(condition: .onQueue(.main))
    // Finishes a launch that was waiting for the first unlock since a reboot.
    ProtectedDataGate.poll(via: "push")
    guard ProtectedDataGate.isAvailable, !ProtectedDataGate.isDeferring else {
      return completion(.noData)
    }
    BackgroundWakeLedger.notePushReceived()
    let run = Run(completion)
    guard isEnabled else { return run.finish("skipped", why: "off") }
    register()  // a pocketed app can live for weeks without a launch to renew the token
    guard BackgroundLocationRuntime.wasArmed else { return run.finish("skipped", why: "unarmed") }
    guard UIApplication.shared.applicationState != .active else {
      return run.finish("skipped", why: "active")
    }
    if let since = handlingSince, abs(since.timeIntervalSinceNow) < handlingMaxSeconds {
      return run.finish("skipped", why: "busy")
    }
    let mine = Date()
    handlingSince = mine

    let runtime = BackgroundLocationRuntime.shared
    // Idempotent. A push can arrive before `IrohLaunchClassifier` has decided, and so before the
    // launch has started the runtime.
    runtime.start()
    DispatchQueue.main.asyncAfter(deadline: .now() + deadlineSeconds) {
      run.finish("deadline")
    }
    OneShotLocation.request(timeout: fixTimeoutSeconds) { fix in
      run.fix = fix
      Task {
        await runtime.servicePush(fix: fix)
        await MainActor.run {
          if handlingSince == mine { handlingSince = nil }
          run.finish("completed")
        }
      }
    }
  }

  /// One wake's ending: counted, reported, and the completion handler called, exactly once.
  private final class Run {
    var fix: CLLocation?
    private var completion: ((UIBackgroundFetchResult) -> Void)?
    private let started = Date()

    init(_ completion: @escaping (UIBackgroundFetchResult) -> Void) {
      self.completion = completion
    }

    func finish(_ reason: String, why: String? = nil) {
      dispatchPrecondition(condition: .onQueue(.main))
      guard let completion else { return }
      self.completion = nil
      BackgroundWakeLedger.notePushEnded(reason, hadFix: fix != nil)
      var detail = "ran_ms=\(Int(Date().timeIntervalSince(started) * 1000))"
      if let fix {
        detail += " accuracy_m=\(Int(fix.horizontalAccuracy))"
      } else if why == nil {
        detail += " fix=none"
      }
      if let why { detail += " why=\(why)" }
      BackgroundLocationRuntime.shared.reportPush(reason, detail)
      completion(why == nil ? .newData : .noData)
    }
  }
}

/// One fresh position from a `CLLocationManager` of its own.
///
/// Not `requestLocation()` on the runtime's manager: that call does not combine with
/// `startUpdatingLocation()`, which the runtime always has running.
private final class OneShotLocation: NSObject, CLLocationManagerDelegate {
  /// Older than this is a cached position, which is what the phone already knew.
  private static let maxAge: TimeInterval = 30
  /// Delegates are weak; this is what keeps a request alive until it answers.
  private static var pending: Set<OneShotLocation> = []

  private let manager = CLLocationManager()
  private var done: ((CLLocation?) -> Void)?

  static func request(timeout: TimeInterval, done: @escaping (CLLocation?) -> Void) {
    dispatchPrecondition(condition: .onQueue(.main))
    let one = OneShotLocation()
    guard one.manager.authorizationStatus == .authorizedAlways else { return done(nil) }
    one.done = done
    pending.insert(one)
    one.manager.delegate = one
    one.manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
    one.manager.allowsBackgroundLocationUpdates = true
    one.manager.requestLocation()
    DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { one.finish(nil) }
  }

  private func finish(_ fix: CLLocation?) {
    guard let done else { return }
    self.done = nil
    manager.delegate = nil
    manager.stopUpdatingLocation()
    Self.pending.remove(self)
    done(fix)
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    let fix = locations.last {
      $0.horizontalAccuracy >= 0 && abs($0.timestamp.timeIntervalSinceNow) <= Self.maxAge
    }
    finish(fix)
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    finish(nil)
  }
}
