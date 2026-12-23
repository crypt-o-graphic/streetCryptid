/**
 * A location push starts the extension only if the build has every one of these, and a build
 * missing one says nothing: iOS just never delivers, or never gives a token. The plugin is the
 * build's half; `PushWake.swift`, `WakeShared.swift` and the extension are the other.
 */
import { readFileSync } from 'fs';
import path from 'path';

const root = path.resolve(__dirname, '../../../..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

const { expo } = JSON.parse(read('app.json')) as {
  expo: {
    plugins: unknown[];
    ios: { bundleIdentifier: string; infoPlist: Record<string, unknown>; entitlements: object };
  };
};

it('keeps the push entitlement and adds the extension through its plugin', () => {
  expect(expo.ios.entitlements).toHaveProperty('aps-environment');
  expect(expo.plugins).toContain('./plugins/withLocationPushExtension');
  // The silent push that runs the app itself (`SilentWake.swift`) needs the background mode, or
  // iOS delivers it only while the app is already running.
  expect(expo.ios.infoPlist.UIBackgroundModes).toContain('remote-notification');
});

it('registers each token under its own kind and answers every silent push', () => {
  const silent = read('modules/iroh-location/ios/SilentWake.swift');
  expect(silent).toContain('kind: "background"');
  expect(read('modules/iroh-location/ios/PushWake.swift')).toContain('kind: "location"');
  // iOS stops delivering to an app that leaves a push unanswered: one completion per ending.
  expect(silent).toContain('completion(why == nil ? .newData : .noData)');
  const bootstrap = read('modules/iroh-location/ios/IrohBackgroundBootstrap.swift');
  for (const hook of [
    'SilentWake.didRegister(deviceToken)',
    'SilentWake.didFailToRegister(error)',
    'SilentWake.handle(completion: completionHandler)',
  ]) {
    expect(bootstrap).toContain(hook);
  }
});

it('shares one App Group between the plugin and the Swift on both sides', () => {
  const group = `group.${expo.ios.bundleIdentifier}`;
  expect(read('modules/iroh-location/ios/WakeShared.swift')).toContain(
    `static let appGroup = "${group}"`
  );
  expect(read('plugins/withLocationPushExtension.js')).toContain(
    'return `group.${config.ios.bundleIdentifier}`'
  );
});

it('keeps the extension out of the pod and its shared file in it', () => {
  // The pod globs `*.swift` at the top level only. The extension's file must stay in a
  // subdirectory, or it is compiled into the app, where `CLLocationPushServiceExtension`
  // has no business; and `WakeShared.swift` must stay at the top, or the app cannot mint for it.
  const podspec = read('modules/iroh-location/ios/IrohLocation.podspec');
  expect(podspec).toContain("s.source_files = '*.swift', 'generated/**/*.swift'");
  expect(() => read('modules/iroh-location/ios/extension/LocationPushService.swift')).not.toThrow();
});

it('never lets the extension open the app\u2019s stores or start a node', () => {
  const swift = read('modules/iroh-location/ios/extension/LocationPushService.swift')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  for (const forbidden of ['nodeHost(', 'acquireBackground', 'LocationNode', 'UIApplication']) {
    expect(swift).not.toContain(forbidden);
  }
  expect(swift).toContain('wakePublish(');
});
