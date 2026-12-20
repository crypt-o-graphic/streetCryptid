import ExpoModulesCore
import Foundation
import UIKit

/// Everything that has to happen before — or without — React Native.
///
/// ## Why a subscriber and not the module's `OnCreate`
///
/// An Expo module is created when the JS module registry is built, which means every line of
/// `IrohLocationModule.definition()` is downstream of the JavaScript bundle loading. That is fine
/// while every launch starts React. It stops being fine the moment a background launch does not,
/// and it was already not fine for MetricKit: a payload arrives shortly after the launch FOLLOWING
/// the crash and is never redelivered, so a subscriber registered when JS first asks would miss
/// every launch that matters.
///
/// ## Why `willFinishLaunchingWithOptions`
///
/// `subscriberDidRegister()` runs from `+load`, before `main()` — far too early to be building a
/// `CLLocationManager` or touching `MXMetricManager`. `didFinishLaunchingWithOptions` on a
/// subscriber runs AFTER the app delegate's own. `willFinishLaunching` is the one hook that runs on
/// the main thread, after `main()`, and before anything else.
///
/// ## Why the launch is classified LATER (SDK 58, the scene life cycle)
///
/// The iOS 27 SDK requires the UIKit scene life cycle, and under it React is started by the scene
/// delegate when a scene connects — after both app-delegate launch callbacks. It also takes away the
/// signal this file used to decide with: `applicationState` describes the app's scenes, and before
/// any has connected it is not evidence that the launch is a background one. So the work only a
/// background launch does is no longer done here but by `IrohLaunchClassifier`, once, when there is
/// evidence: a scene going to the screen, or one that has settled in the background.
///
/// ## The return value is load-bearing
///
/// `ExpoAppDelegateSubscriberManager` reduces subscribers with `?? false || result`, and
/// short-circuits to `true` only when NO subscriber implements the method. Once ours does, the
/// reduction starts at `false` — so returning anything but `true` here breaks universal-link cold
/// launches, and `associatedDomains: applinks:streetcrypt.id` is a live path.
public class IrohBackgroundAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    willFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // 1. MetricKit, first and unconditionally. `start()` is idempotent, and the module's `OnCreate`
    //    still calls it — this is the earlier of two registrations, not a move.
    MetricKitDiagnostics.shared.start()

    // 1a. The parked-phone wake. `BGTaskScheduler` insists every handler is registered before the
    //     app finishes launching — on EVERY launch, including the one it launches us for.
    NativeRefreshTask.register()

    // 2. Build the location runtime HERE, on the main thread, on every launch — foreground ones
    //    included, and before anything decides whether to start it.
    //
    //    Core Location delivers to the run loop of the thread that created the manager. Leave the
    //    first touch to JS and it lands on a bridge thread — `handOverNativeBackground` is an
    //    `AsyncFunction`, so a Swift concurrency worker with no run loop — and the process never
    //    receives a single location. Construction only: nothing is armed or started by it, and a
    //    launch that is not sharing pays for one idle `CLLocationManager`. See
    //    `BackgroundLocationRuntime.shared`.
    _ = BackgroundLocationRuntime.shared

    // 2a. Memory footprint at the moments a jetsam kill is decided (`process.footprint`): going off
    //     screen, coming back, a memory warning. Observers only; nothing is sampled here.
    ProcessFootprintSampler.install()

    // 3. Everything that depends on whether this is a background launch. See the type docs.
    //    A silent push is a background launch too, and its key says so before any scene connects.
    IrohLaunchClassifier.begin(
      locationLaunch: launchOptions?[.location] != nil,
      pushLaunch: launchOptions?[.remoteNotification] != nil)

    // MUST be true — see the note above about the subscriber reduction.
    return true
  }

  /// What depends on the kind of launch. Called exactly once per process, on main, by
  /// `IrohLaunchClassifier`.
  ///
  /// Everything in it reads or writes app data, so on a launch before the phone's first unlock it
  /// waits for that unlock (`ProtectedDataGate`). Meanwhile a launch that was sharing asks for a
  /// refresh wake, because a phone that reboots and then sits still has no other way back.
  static func finishLaunch(background: Bool, locationLaunch: Bool, via: String) {
    let ranNow = ProtectedDataGate.whenAvailable {
      finishUnlockedLaunch(background: background, locationLaunch: locationLaunch, via: via)
    }
    guard !ranNow else { return }
    let armed = BackgroundLocationRuntime.wasArmed
    NSLog(
      "[iroh-location] bootstrap: launch before first unlock, via=\(via) location_launch="
        + "\(locationLaunch) armed_marker=\(armed)")
    if armed {
      NativeRefreshTask.schedule()
      ProtectedDataGate.holdForUnlock()
    }
  }

  private static func finishUnlockedLaunch(background: Bool, locationLaunch: Bool, via: String) {
    BackgroundLocationRuntime.launchVia = via
    // The wake ledger, before anything can spend the budget it is measuring. A scene-classified
    // launch reaches here a run-loop turn or so after its scene connects.
    BackgroundWakeLedger.noteLaunch(background: background)

    // Rust telemetry, but ONLY on a launch that will not start React.
    //
    // The OTLP layer is dormant until something hands it an endpoint, and a JS-free wake has
    // nothing to hand it one. A FOREGROUND launch does — `init()` calls `configureTelemetry` within
    // a second — and doing it here as well means Rust reconfigures, which begins by shutting the
    // previous pipeline down and blocks on the exporter's blocking HTTP client. Caught on the
    // simulator doing exactly that: the launch stalled inside the `mirror-secrets` phase.
    // `TelemetryConfigurator` makes a repeat call idempotent regardless; this gate is the other
    // half, so a foreground launch does no telemetry work at all before React is up.
    if background, let persisted = TelemetryConfigurator.persisted {
      TelemetryConfigurator.apply(
        endpoint: persisted.endpoint, instanceId: persisted.instanceId, remember: false)
    }

    NSLog(
      "[iroh-location] bootstrap: background=\(background) via=\(via) location_launch="
        + "\(locationLaunch) armed=\(BackgroundLocationRuntime.wasArmed)")

    // Arm the Core Location ladder if sharing was on when we last ran.
    //
    // Only on a launch with no JS coming, for the same reason as the telemetry gate above: a
    // foreground launch reaches `startNativeBackground` within a second and arms the ladder
    // properly, with the event sink wired. Arming it here first would make that later call a no-op
    // (`start()` is idempotent) and strand the gate seed this call captured before any sink existed
    // — see `seedGateFromCache`. Gating keeps a foreground launch's ladder exactly as JS arms it.
    //
    // There is no ownership decision here any more. The runtime used to have to be told it could
    // build a node (`adoptNodeOwnership`), and the app had to take the stores back if it was opened
    // later. Both now hold leases on ONE node through `NodeHost`, so a delivery on a JS-free launch
    // simply acquires it, and an app opened later adopts the same one.
    //
    // A process nobody opened is one iOS will not keep running, and the stop it is dwelling on may
    // have to be declared before it has been proven. See `speculativeStop`.
    BackgroundLocationRuntime.launchedInBackground = background || locationLaunch
    if BackgroundLocationRuntime.wasArmed && (background || locationLaunch) {
      BackgroundLocationRuntime.shared.start()
    }
    // Apple may have changed either push token since the last launch. Does nothing if wakes are
    // switched off.
    PushWake.register()
  }

  /// Decide, for every scene that connects, whether React Native is held back until that scene
  /// comes to the screen, and publish it. `background` is "not on screen yet", which as of iOS 27 is
  /// every connecting scene (see `IrohLaunchClassifier`), so in practice Release always holds.
  ///
  /// Rewriting the flag unconditionally is the safety property. The generated `SceneDelegate`
  /// posts `IrohLaunchClassifier.sceneWillConnect` synchronously before it reads the flag, so the
  /// value it reads is always this scene's, never one an earlier launch left behind.
  ///
  /// Two copies of a predicate this load-bearing WILL drift: one of them says "own the stores" and
  /// the other says "start React", and the pair that disagrees is a mounted app that cannot claim
  /// its own node. So it is computed here, where the state is legible, and read from UserDefaults
  /// by the generated SceneDelegate — which cannot import this module and should not have to.
  ///
  /// DEBUG never defers: `expo-dev-launcher` owns the React delegate seam in dev-client builds, so
  /// deferring there is both unnecessary and hard to reason about.
  static func decideReactNativeDeferral(background: Bool) -> Bool {
    // Before the first unlock the flag cannot be written, and the generated SceneDelegate holds a
    // scene back on its own while protected data is unavailable.
    guard ProtectedDataGate.isAvailable else { return true }
    let defaults = UserDefaults.standard
#if DEBUG
    let defer_ = false
#else
    let killed = defaults.bool(forKey: "sc.bg.defer_rn_disabled")
    let defer_ = background && !killed
#endif
    defaults.set(defer_, forKey: "sc.bg.rn_deferred")
    return defer_
  }

  // Silent pushes from the wake service, which run this process. See `SilentWake`. (A location
  // push never arrives here: iOS hands it to the extension.)

  public func application(
    _ application: UIApplication,
    didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
  ) {
    SilentWake.didRegister(deviceToken)
  }

  public func application(
    _ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error
  ) {
    SilentWake.didFailToRegister(error)
  }

  public func application(
    _ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    SilentWake.handle(completion: completionHandler)
  }

  // Under the scene life cycle UIKit no longer calls these on the app delegate; ExpoAppSceneDelegate
  // forwards the scene's own transitions to every subscriber instead.

  public func applicationDidEnterBackground(_ application: UIApplication) {
    BackgroundWakeLedger.enterBackground()
    // Whatever the app published while on screen deleted the wake kit; leave one behind.
    WakeKitMinter.request()
    // Keep a wake requested whenever we leave the screen; iOS may have run and consumed the last.
    NativeRefreshTask.schedule()
  }

  public func applicationWillEnterForeground(_ application: UIApplication) {
    ProtectedDataGate.poll(via: "foreground")
    BackgroundWakeLedger.enterForeground()
    PushWake.register()
    // What iOS holds, for `wake.refresh_os_*` on the next `device.health`.
    NativeRefreshTask.probePending()
  }
}

/// Classifies this launch — once per process — and runs `finishLaunch` with the answer.
///
/// ## A connecting scene says nothing
///
/// Until 2026-12 the answer was the scene's `activationState` as it connected: `.background` meant a
/// background launch, anything else someone opening the app. UIKit never says `.background` there.
/// Measured on iOS 27.2, a tap and a location relaunch both connect `.unattached` with
/// `applicationState == .background`, and neither has any launch options:
///
///     opened:     willConnect(unattached) -> sceneWillEnterForeground(unattached) -> inactive -> active
///     relaunched: willConnect(unattached) -> next main turn: background
///
/// So every launch read as a foreground one. 44 of 44 starts on two iPhones (2026-12-11..15) reported
/// `bg=0 launch=scene:unattached`, 38 of them off screen: each background relaunch booted React and
/// drew the map in a pocket (100-380 MB where the native runtime needs ~10), and iOS killed both
/// phones for memory about ten times a day.
///
/// ## Evidence, in the order it can arrive
///
/// 1. `UIApplication.LaunchOptionsKey.location`: a background launch, decided in
///    `willFinishLaunching`. iOS 27 was not seen to set it; it costs nothing to keep.
///    `.remoteNotification` likewise: we are only ever sent silent pushes.
/// 2. A scene on its way to the screen (`sceneWillShow`, posted by the generated `SceneDelegate`
///    BEFORE it starts React): someone opened the app.
/// 3. A connected scene that has settled in `.background`: a background launch.
/// 4. No scene within `sceneWait`: a background launch. It has to be a wait and not the next main
///    turn, because the first launch after an install connected its scene 100 ms after that turn.
///
/// React does not wait on this: the scene holds it back on every launch and starts it on (2). What
/// waits is `finishLaunch`, so Core Location events that beat the answer go through `hold`.
///
/// `launch=` on `location.runtime{event=started}` says which decided. Main thread only.
enum IrohLaunchClassifier {
  /// Must match `SCENE_WILL_CONNECT` in `plugins/withDeferredReactNativeStart.js`.
  static let sceneWillConnect = Notification.Name("IrohLocationSceneWillConnect")
  /// Must match `SCENE_WILL_SHOW` there.
  static let sceneWillShow = Notification.Name("IrohLocationSceneWillShow")

  /// How long a launch may go without a scene, or a scene without a state, before it is a
  /// background one. Well inside the time iOS gives any background launch.
  private static let sceneWait: TimeInterval = 1
  private static let settlePoll: TimeInterval = 0.05

  private static var decided = false
  private static var begun = false
  private static var observers: [NSObjectProtocol] = []
  private static var held: [() -> Void] = []

  static func begin(locationLaunch: Bool, pushLaunch: Bool) {
    dispatchPrecondition(condition: .onQueue(.main))
    begun = true
    // `queue: nil` runs the block synchronously on the posting thread — the scene delegate, on
    // main — so what it publishes is there before the scene reads it.
    let center = NotificationCenter.default
    observers = [
      center.addObserver(forName: sceneWillConnect, object: nil, queue: nil) { note in
        // A launch iOS made while the phone was locked (a prewarm, a location relaunch) and that
        // someone is now opening: finish it before React starts and calls into the runtime.
        ProtectedDataGate.poll(via: "scene")
        guard let scene = note.object as? UIScene else { return }
        // Only the React decision is every scene's to make; the launch is classified once.
        _ = IrohBackgroundAppDelegateSubscriber.decideReactNativeDeferral(
          background: !isOnScreen(scene.activationState))
        guard !decided else { return }
        let deadline = Date().addingTimeInterval(sceneWait)
        DispatchQueue.main.async { settle(scene, locationLaunch: locationLaunch, deadline: deadline) }
      },
      center.addObserver(forName: sceneWillShow, object: nil, queue: nil) { _ in
        ProtectedDataGate.poll(via: "scene")
        decide(background: false, locationLaunch: locationLaunch, via: "scene:foreground")
      },
    ]

    if locationLaunch {
      decide(background: true, locationLaunch: true, via: "location")
      return
    }
    if pushLaunch {
      decide(background: true, locationLaunch: false, via: "push")
      return
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + sceneWait) {
      // A connected scene is `settle`'s to judge.
      guard UIApplication.shared.connectedScenes.isEmpty else { return }
      decide(background: true, locationLaunch: false, via: "no-scene")
    }
  }

  /// Keep a Core Location event that arrived before the launch was classified, and hand it over
  /// afterwards. Returns whether it was kept. A background launch starts the runtime when it is
  /// classified and an event delivered before that is dropped (`guard running`), and a visit or a
  /// fence exit is often the very thing that launched us.
  static func hold(_ event: @escaping () -> Void) -> Bool {
    guard begun, !decided else { return false }
    held.append(event)
    return true
  }

  /// Wait for a connected scene to leave `.unattached`. One opened by a person never gets here: it
  /// is on screen, or has posted `sceneWillShow`, by the next main turn.
  private static func settle(_ scene: UIScene, locationLaunch: Bool, deadline: Date) {
    guard !decided else { return }
    let state = scene.activationState
    if state == .unattached, Date() < deadline {
      DispatchQueue.main.asyncAfter(deadline: .now() + settlePoll) {
        settle(scene, locationLaunch: locationLaunch, deadline: deadline)
      }
      return
    }
    decide(
      background: !isOnScreen(state), locationLaunch: locationLaunch,
      via: "scene:\(sceneStateName(state))")
  }

  private static func isOnScreen(_ state: UIScene.ActivationState) -> Bool {
    state == .foregroundActive || state == .foregroundInactive
  }

  private static func sceneStateName(_ state: UIScene.ActivationState) -> String {
    switch state {
    case .unattached: return "unattached"
    case .foregroundActive: return "active"
    case .foregroundInactive: return "inactive"
    case .background: return "background"
    @unknown default: return "unknown"
    }
  }

  /// Runs `finishLaunch`, then the held events, the first time it is called.
  private static func decide(background: Bool, locationLaunch: Bool, via: String) {
    guard !decided else { return }
    decided = true
    IrohBackgroundAppDelegateSubscriber.finishLaunch(
      background: background, locationLaunch: locationLaunch, via: via)
    let events = held
    held = []
    for event in events { event() }
  }
}
