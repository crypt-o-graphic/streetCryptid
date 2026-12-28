const { withAppExtension } = require('./withLocationPushExtension');

/**
 * Adds the iOS widget extension: the third process of the app, which runs the app's own
 * receive over the state in the App Group and draws friends' newest positions
 * (`modules/iroh-location/ios/widget/FriendsWidget.swift`, `docs/social/ONE-PATH.md`).
 *
 * It is the Location Push extension's target with a different extension point: the same App
 * Group, the same Rust library, no CocoaPods and nothing of Expo or React.
 *
 * **Off unless `SC_WIDGET_EXTENSION=1` is set at prebuild.** The data path is built and the
 * widget's design is not, and a target that is in the project is in the widget gallery of
 * every build made from it.
 */
const TARGET = 'FriendsWidget';

module.exports = function withFriendsWidgetExtension(config) {
  if (process.env.SC_WIDGET_EXTENSION !== '1') return config;
  return withAppExtension(config, {
    target: TARGET,
    extensionPoint: 'com.apple.widgetkit-extension',
    sources: [['widget', 'FriendsWidget.swift']],
    frameworks: ['WidgetKit', 'SwiftUI'],
    // Interactive configuration and edge-to-edge content are iOS 17.
    deploymentTarget: '17.0',
  });
};

module.exports.TARGET = TARGET;
