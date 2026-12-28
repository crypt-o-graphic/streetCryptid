const { withAppExtension } = require('./withLocationPushExtension');
const { addAppMapSpike } = require('./widgetAppMapSpike');

/**
 * Adds the iOS widget extension: the third process of the app, which runs the app's own
 * receive over the state in the App Group and draws friends' newest positions
 * (`modules/iroh-location/ios/widget/FriendsWidget.swift`, `docs/social/ONE-PATH.md`).
 *
 * It is the Location Push extension's target with a different extension point: the same App
 * Group, the same Rust library, no CocoaPods and nothing of Expo or React.
 *
 * It is in every build. It needs iOS 17; on an older iOS the app runs and the widgets are not
 * offered. As with the push extension, EAS needs a provisioning profile for its bundle id
 * (`appExtensions`, set here).
 */
const TARGET = 'FriendsWidget';

module.exports = function withFriendsWidgetExtension(config) {
  return withAppExtension(config, {
    target: TARGET,
    extensionPoint: 'com.apple.widgetkit-extension',
    sources: [['widget', 'FriendsWidget.swift']],
    frameworks: ['WidgetKit', 'SwiftUI'],
    // Interactive configuration and edge-to-edge content are iOS 17.
    deploymentTarget: '17.0',
    // SPIKE (spike/widget-app-render): the app's own map raster inside the widget.
    customize: (project, context) => addAppMapSpike(project, TARGET, context),
  });
};

module.exports.TARGET = TARGET;
