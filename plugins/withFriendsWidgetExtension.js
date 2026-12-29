const PbxFile = require('xcode/lib/pbxFile');
const path = require('path');

const { withAppExtension } = require('./withLocationPushExtension');

/**
 * Adds the iOS widget extension: the third process of the app, which runs the app's own
 * receive over the state in the App Group and shows friends' newest positions
 * (`modules/iroh-location/ios/widget/FriendsWidget.swift`, `docs/social/ONE-PATH.md`).
 *
 * It is the Location Push extension's target with a different extension point: the same App
 * Group, the same Rust library, no CocoaPods and nothing of Expo or React.
 *
 * Its maps are drawn by the app's own map code, so the target also carries the map renderer
 * (`addMapRenderer` below): a Hermes runtime and React Native Skia's bindings on CPU Skia,
 * running a bundle of `src/features/map` compiled while the target builds.
 *
 * It is in every build. It needs iOS 17; on an older iOS the app runs and the widgets are not
 * offered. As with the push extension, EAS needs a provisioning profile for its bundle id
 * (`appExtensions`, set here).
 */
const TARGET = 'FriendsWidget';
const MODULE = path.join('modules', 'iroh-location');
const SKIA = path.join('node_modules', '@shopify', 'react-native-skia');
/** The build phase that compiles the map bundle; its name is how a second run finds it. */
const BUNDLE_PHASE = 'Compile the widget map';
const BUNDLE = 'widget-map.hbc';
/** Compiled into the target beside the Swift: the bridge, and the renderer Android shares. */
const RENDERER_SOURCES = [
  [path.join(MODULE, 'ios', 'widget', 'WidgetMapBridge.mm'), 'sourcecode.cpp.objcpp'],
  [path.join(MODULE, 'cpp', 'widget-map', 'WidgetMapRenderer.cpp'), 'sourcecode.cpp.cpp'],
];
const q = (value) => `"${value}"`;

/**
 * Makes the widget target able to draw a map with the app's own map code.
 *
 * - Two sources: the ObjC++ bridge and the shared renderer, which compiles the few `.cpp`
 *   files of React Native Skia's bindings it uses.
 * - A bridging header that adds the bridge to the Rust core's C header.
 * - Header paths for RN Skia, Skia, JSI/Hermes and `CallInvoker.h`.
 * - `libskia.a` and `libsvg.a`, static, from the RN Skia package, and the `hermesvm`
 *   framework linked but NOT embedded: the extension loads the app's copy through the
 *   `@executable_path/../../Frameworks` run path the target already has.
 * - A script phase that bundles `src/features/map/widget/entry.ts` and compiles it with the
 *   `hermesc` that came with that same Hermes, straight into the extension's resources
 *   (`scripts/build-widget-map.sh`). Bytecode is tied to the compiler's version, which is
 *   why the file is built here and never committed.
 *
 * Safe to run on a project that already has all of it.
 */
function addMapRenderer(project, { projectRoot, platformProjectRoot }) {
  const objects = project.hash.project.objects;
  const fromIos = (...parts) =>
    path.relative(platformProjectRoot, path.join(projectRoot, ...parts));
  const src = (...parts) => `$(SRCROOT)/${fromIos(...parts)}`;

  const targets = project.pbxNativeTargetSection();
  const targetKey = Object.keys(targets).find(
    (key) => !key.endsWith('_comment') && [TARGET, q(TARGET)].includes(targets[key].name)
  );
  if (!targetKey) throw new Error(`withFriendsWidgetExtension: no target ${TARGET}`);
  const phases = targets[targetKey].buildPhases;
  const sources = phases.map(({ value }) => objects.PBXSourcesBuildPhase?.[value]).find(Boolean);
  if (!sources) throw new Error(`withFriendsWidgetExtension: ${TARGET} has no sources phase`);
  const groupKey = project.findPBXGroupKey({ name: TARGET });

  for (const [relative, type] of RENDERER_SOURCES) {
    const name = path.basename(relative);
    if (sources.files.some((file) => file.comment === `${name} in Sources`)) continue;
    const file = new PbxFile(fromIos(relative));
    file.uuid = project.generateUuid();
    file.fileRef = project.generateUuid();
    file.sourceTree = 'SOURCE_ROOT';
    file.group = 'Sources';
    // The `xcode` package does not know `.mm`, and a file of unknown type is not compiled.
    file.lastKnownFileType = type;
    project.addToPbxFileReferenceSection(file);
    project.addToPbxGroup(file, groupKey);
    project.addToPbxBuildFileSection(file);
    sources.files.push({ value: file.uuid, comment: `${name} in Sources` });
  }

  const scripts = objects.PBXShellScriptBuildPhase ?? {};
  if (!phases.some(({ value }) => scripts[value]?.name === q(BUNDLE_PHASE))) {
    const output = `$(TARGET_BUILD_DIR)/$(UNLOCALIZED_RESOURCES_FOLDER_PATH)/${BUNDLE}`;
    const { buildPhase } = project.addBuildPhase(
      [],
      'PBXShellScriptBuildPhase',
      BUNDLE_PHASE,
      targetKey,
      {
        shellPath: '/bin/sh',
        // One line: the `xcode` package escapes quotes and nothing else, and CocoaPods'
        // parser reads a backslash before a line end as the end of the string.
        shellScript: [
          `exec "$SRCROOT/${fromIos('scripts', 'build-widget-map.sh')}"`,
          '--hermesc "$SRCROOT/Pods/hermes-engine/destroot/bin/hermesc"',
          `--out "$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/${BUNDLE}"`,
        ].join(' '),
        outputPaths: [q(output)],
      }
    );
    // The bundle is made from whatever `src/features/map` imports, which no list of inputs
    // here would keep up with; it takes about a second.
    buildPhase.alwaysOutOfDate = 1;
  }

  const skiaLibs = (slice) =>
    ['libskia', 'libsvg'].map((lib) => q(src(SKIA, 'libs', 'ios', `${lib}.xcframework`, slice)));
  const hermes = (slice) =>
    q(
      `$(SRCROOT)/Pods/hermes-engine/destroot/Library/Frameworks/universal/hermesvm.xcframework/${slice}`
    );
  const merge = (current, extra) => {
    const list = current === undefined ? [q('$(inherited)')] : [].concat(current);
    for (const value of extra) if (!list.includes(value)) list.push(value);
    return list;
  };

  const configurations = project.pbxXCBuildConfigurationSection();
  for (const key of Object.keys(configurations)) {
    const settings = configurations[key].buildSettings;
    if (!settings || ![TARGET, q(TARGET)].includes(settings.PRODUCT_NAME)) continue;
    const perSdk = (setting, sdk, extra) => {
      const name = `"${setting}[sdk=${sdk}*]"`;
      settings[name] = merge(settings[name], extra);
    };
    perSdk('LIBRARY_SEARCH_PATHS', 'iphoneos', skiaLibs('ios-arm64_arm64e'));
    perSdk(
      'LIBRARY_SEARCH_PATHS',
      'iphonesimulator',
      skiaLibs('ios-arm64_arm64e_x86_64-simulator')
    );
    perSdk('FRAMEWORK_SEARCH_PATHS', 'iphoneos', [hermes('ios-arm64')]);
    perSdk('FRAMEWORK_SEARCH_PATHS', 'iphonesimulator', [hermes('ios-arm64_x86_64-simulator')]);
    Object.assign(settings, {
      SWIFT_OBJC_BRIDGING_HEADER: q(src(MODULE, 'ios', 'widget', 'FriendsWidget-Bridging.h')),
      CLANG_CXX_LANGUAGE_STANDARD: q('c++20'),
      CLANG_CXX_LIBRARY: q('libc++'),
      // RN Skia's and Skia's headers are not written for -Wall in someone else's target.
      GCC_WARN_INHIBIT_ALL_WARNINGS: 'YES',
      // The script reads the repository and writes into the product.
      ENABLE_USER_SCRIPT_SANDBOXING: 'NO',
      HEADER_SEARCH_PATHS: merge(settings.HEADER_SEARCH_PATHS, [
        ...['', 'skia', 'api', 'jsi', 'rnskia', 'utils', path.join('api', 'third_party')].map(
          (dir) => q(src(SKIA, 'cpp', dir))
        ),
        q('$(SRCROOT)/Pods/hermes-engine/destroot/include'),
        q(src('node_modules', 'react-native', 'ReactCommon', 'callinvoker')),
        q('$(SRCROOT)/Pods/Headers/Public/React-cxxstableapi'),
      ]),
      GCC_PREPROCESSOR_DEFINITIONS: merge(settings.GCC_PREPROCESSOR_DEFINITIONS, [
        q('SK_METAL=1'),
        q('SK_GANESH=1'),
        q('SK_IMAGE_READ_PIXELS_DISABLE_LEGACY_API=1'),
        q('SK_DISABLE_LEGACY_SHAPER_FACTORY=1'),
      ]),
      OTHER_LDFLAGS: merge(settings.OTHER_LDFLAGS, [
        q('-lskia'),
        q('-lsvg'),
        q('-lc++'),
        q('-lz'),
        ...[
          'hermesvm',
          'CoreGraphics',
          'CoreText',
          'Metal',
          'QuartzCore',
          'CoreVideo',
          'ImageIO',
          'Accelerate',
        ].map((framework) => q(`-framework ${framework}`)),
      ]),
    });
  }
}

module.exports = function withFriendsWidgetExtension(config) {
  return withAppExtension(config, {
    target: TARGET,
    extensionPoint: 'com.apple.widgetkit-extension',
    sources: [['widget', 'FriendsWidget.swift']],
    frameworks: ['WidgetKit', 'SwiftUI'],
    // Interactive configuration and edge-to-edge content are iOS 17.
    deploymentTarget: '17.0',
    customize: addMapRenderer,
  });
};

module.exports.TARGET = TARGET;
module.exports.addMapRenderer = addMapRenderer;
