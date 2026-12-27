import CoreLocation
import Foundation
import UIKit

/// Silent pushes from the wake service: the wake that runs THIS process.
///
/// ## Why both
///
/// A location push (`PushWake`) starts the extension, which publishes one position from the wake
/// kit and can do nothing else: it cannot open the app's stores, pull friends, renew a token, mint
/// the next kit or notice that the app is stuck. Twelve tickets are a day of wakes, and a kit is
/// only ever minted here. So a few times a day the service also sends a silent push, which iOS
/// answers by running the app in the background for about thirty seconds. That wake does what
/// `NativeRefreshTask` does when iOS grants it one, which in the week to 2026-12-03 was about
/// sixty times between eleven iPhones.
///
/// It is the slower clock on purpose. iOS rations silent pushes and delivers fewer to an app that
/// is sent many, and it never delivers one to an app its owner force-quit; the location push has
/// neither limit.
///
/// ## What one wake does
///
/// Takes ONE fresh position first, then publishes and pulls (`BackgroundLocationRuntime
/// .servicePush`), which also leaves a new wake kit behind. Without the position a wake would
/// repeat the last thing the phone knew: an iPhone that left home unnoticed would say "parked
/// here" at home with a new time on it.
///
/// iOS judges later wakes by how this one was used, so the completion handler is always called,
/// once, by `deadlineSeconds`. Work still running then is covered by its own background
/// assertions.
///
/// ## What it gives away
///
/// The phone's ordinary push token, to the same service and on the same terms as the location
/// one: kept with the day it was last refreshed and nothing else, never beside a trail, a friend
/// or an endpoint id. The service holds the two tokens as unrelated rows. Asking for the token
/// shows no prompt: only visible notifications need permission, and we never send one.
///
/// Main thread only. The switch, the service's address and its key are `PushWake`'s.
enum SilentWake {
  /// The token the service last accepted, where it went, and when. Kept to know when to renew, and
  /// to be able to name the token when the owner opts out.
  private static let tokenKey = "sc.wake.bg_token"
  private static let tokenUrlKey = "sc.wake.bg_token_url"
  private static let tokenAtKey = "sc.wake.bg_token_at_ms"

  private static let fixTimeoutSeconds: TimeInterval = 10
  private static let deadlineSeconds: TimeInterval = 25

  private static let defaults = UserDefaults.standard
  private static var uploading = false
  /// When the wake being serviced began. A time and not a flag: work that never returns must not turn
  /// away every later wake for the life of the process.
  private static var handlingSince: Date?
  private static let handlingMaxSeconds: TimeInterval = 5 * 60

  // MARK: - The token

  /// Ask iOS for the current token, which comes back through `didRegister`. Apple says to ask on
  /// every launch, because a token can change. `PushWake.register` calls this once it knows wakes
  /// are on and the phone shares in the background.
  static func register() {
    dispatchPrecondition(condition: .onQueue(.main))
    UIApplication.shared.registerForRemoteNotifications()
  }

  /// Wakes were switched off. Told to iOS first: from here Apple answers "unregistered" for the
  /// token, so the service drops it at its next round even if the removal never arrives.
  static func unregister() {
    dispatchPrecondition(condition: .onQueue(.main))
    guard defaults.string(forKey: tokenKey) != nil else { return }
    UIApplication.shared.unregisterForRemoteNotifications()
    removeToken()
  }

  /// An opt-out whose request did not get through is asked again.
  static func retryRemoval() {
    if defaults.string(forKey: tokenKey) != nil { removeToken() }
  }

  static func didRegister(_ deviceToken: Data) {
    dispatchPrecondition(condition: .onQueue(.main))
    guard PushWake.isEnabled, BackgroundLocationRuntime.wasArmed else { return }
    BackgroundWakeLedger.noteSilentRegistration(error: nil)
    let token = deviceToken.map { String(format: "%02x", $0) }.joined()
    let url = PushWake.serviceUrl
    let age = Date().timeIntervalSince1970 - defaults.double(forKey: tokenAtKey) / 1000
    let current =
      defaults.string(forKey: tokenKey) == token && defaults.string(forKey: tokenUrlKey) == url
      && age >= 0 && age < PushWake.renewAfter
    guard !current, !uploading else { return }
    uploading = true
    PushWake.send("PUT", "/v1/token", token: token, kind: "background", to: url) { ok in
      uploading = false
      BackgroundWakeLedger.noteSilentUpload(ok: ok)
      guard ok else { return }  // the next launch, foreground or wake tries again
      defaults.set(token, forKey: tokenKey)
      defaults.set(url, forKey: tokenUrlKey)
      defaults.set(Date().timeIntervalSince1970 * 1000, forKey: tokenAtKey)
      if !PushWake.isEnabled { removeToken() }  // switched off while this was on its way
    }
  }

  /// No token. A build without the `aps-environment` entitlement ends here.
  static func didFailToRegister(_ error: Error) {
    let ns = error as NSError
    BackgroundWakeLedger.noteSilentRegistration(error: "\(ns.domain):\(ns.code)")
    NSLog("[iroh-location] push registration failed: \(error.localizedDescription)")
  }

  private static func removeToken() {
    guard let token = defaults.string(forKey: tokenKey),
      let url = defaults.string(forKey: tokenUrlKey)
    else { return }
    PushWake.send("POST", "/v1/token/remove", token: token, to: url) { ok in
      // Kept on failure, so the next launch can ask again. Left alone if switched back on.
      guard ok, !PushWake.isEnabled else { return }
      for key in [tokenKey, tokenUrlKey, tokenAtKey] { defaults.removeObject(forKey: key) }
    }
  }

  // MARK: - A wake

  static func handle(completion: @escaping (UIBackgroundFetchResult) -> Void) {
    dispatchPrecondition(condition: .onQueue(.main))
    // Finishes a launch that was waiting for the first unlock since a reboot.
    ProtectedDataGate.poll(via: "push")
    guard ProtectedDataGate.isAvailable, !ProtectedDataGate.isDeferring else {
      return completion(.noData)
    }
    BackgroundWakeLedger.noteSilentReceived()
    let run = Run(completion)
    guard PushWake.isEnabled else { return run.finish("skipped", why: "off") }
    // A pocketed app can live for weeks without a launch to renew either token.
    PushWake.register()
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
      BackgroundWakeLedger.noteSilentEnded(reason, hadFix: fix != nil)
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
