const PbxFile = require('xcode/lib/pbxFile');
const path = require('path');

/**
 * SPIKE (branch spike/widget-app-render). Makes the widget extension able to run the app's
 * own map raster: bare Hermes + React Native Skia's JSI bindings on CPU Skia
 * (`modules/iroh-location/ios/widget/spike/AppMapRenderer.mm`).
 *
 * Adds to the existing widget target, and is safe to run twice:
 * - one ObjC++ source, which also compiles RN Skia's few `.cpp` files;
 * - the bytecode bundle and its fixed inputs as resources;
 * - a bridging header that adds the renderer to the Rust core's C header;
 * - header paths for RN Skia, Skia, JSI/Hermes and `CallInvoker.h`;
 * - `libskia.a` and `libsvg.a` (static, from the RN Skia package), and the `hermesvm`
 *   framework linked but NOT embedded: the extension loads the app's copy through the
 *   `@executable_path/../../Frameworks` run path the target already has.
 */
const SPIKE_DIR = path.join('modules', 'iroh-location', 'ios', 'widget', 'spike');
const SOURCES = ['AppMapRenderer.mm'];
const RESOURCES = ['app-map.hbc', 'app-map-case.json', 'app-map-14-2624-5721.scg1'];
const SKIA = path.join('node_modules', '@shopify', 'react-native-skia');
const q = (value) => `"${value}"`;

function addAppMapSpike(project, targetName, { projectRoot, platformProjectRoot }) {
  const objects = project.hash.project.objects;
  const fromIos = (...parts) => path.relative(platformProjectRoot, path.join(projectRoot, ...parts));
  const src = (...parts) => `$(SRCROOT)/${fromIos(...parts)}`;

  const targets = project.pbxNativeTargetSection();
  const targetKey = Object.keys(targets).find(
    (key) => !key.endsWith('_comment') && [targetName, q(targetName)].includes(targets[key].name)
  );
  if (!targetKey) throw new Error(`widgetAppMapSpike: no target ${targetName}`);
  const phaseOf = (isa) => {
    for (const { value } of targets[targetKey].buildPhases) {
      if (objects[isa]?.[value]) return objects[isa][value];
    }
    throw new Error(`widgetAppMapSpike: ${targetName} has no ${isa}`);
  };
  const groupKey = project.findPBXGroupKey({ name: targetName });

  const has = (phase, name) => phase.files.some((file) => file.comment.startsWith(`${name} in `));
  const add = (phase, relative, label) => {
    const name = path.basename(relative);
    if (has(phase, name)) return;
    const file = new PbxFile(fromIos(SPIKE_DIR, relative));
    file.uuid = project.generateUuid();
    file.fileRef = project.generateUuid();
    file.sourceTree = 'SOURCE_ROOT';
    file.group = label;
    // The `xcode` package does not know `.mm`, and an unknown type is not compiled.
    file.lastKnownFileType = name.endsWith('.mm') ? 'sourcecode.cpp.objcpp' : 'file';
    project.addToPbxFileReferenceSection(file);
    project.addToPbxGroup(file, groupKey);
    project.addToPbxBuildFileSection(file);
    phase.files.push({ value: file.uuid, comment: `${name} in ${label}` });
  };
  for (const source of SOURCES) add(phaseOf('PBXSourcesBuildPhase'), source, 'Sources');
  for (const resource of RESOURCES) add(phaseOf('PBXResourcesBuildPhase'), resource, 'Resources');

  const skiaLibs = (slice) =>
    ['libskia', 'libsvg'].map((lib) => q(src(SKIA, 'libs', 'ios', `${lib}.xcframework`, slice)));
  const hermes = (slice) =>
    q(`$(SRCROOT)/Pods/hermes-engine/destroot/Library/Frameworks/universal/hermesvm.xcframework/${slice}`);
  const merge = (current, extra) => {
    const list = current === undefined ? [q('$(inherited)')] : [].concat(current);
    for (const value of extra) if (!list.includes(value)) list.push(value);
    return list;
  };

  const configurations = project.pbxXCBuildConfigurationSection();
  for (const key of Object.keys(configurations)) {
    const settings = configurations[key].buildSettings;
    if (!settings || ![targetName, q(targetName)].includes(settings.PRODUCT_NAME)) continue;
    const libraries = (sdk, extra) => {
      const name = `"LIBRARY_SEARCH_PATHS[sdk=${sdk}*]"`;
      settings[name] = merge(settings[name], extra);
    };
    libraries('iphoneos', skiaLibs('ios-arm64_arm64e'));
    libraries('iphonesimulator', skiaLibs('ios-arm64_arm64e_x86_64-simulator'));
    settings['"FRAMEWORK_SEARCH_PATHS[sdk=iphoneos*]"'] = [q('$(inherited)'), hermes('ios-arm64')];
    settings['"FRAMEWORK_SEARCH_PATHS[sdk=iphonesimulator*]"'] = [
      q('$(inherited)'),
      hermes('ios-arm64_x86_64-simulator'),
    ];
    Object.assign(settings, {
      SWIFT_OBJC_BRIDGING_HEADER: q(src(SPIKE_DIR, 'FriendsWidget-Bridging.h')),
      CLANG_CXX_LANGUAGE_STANDARD: q('c++20'),
      CLANG_CXX_LIBRARY: q('libc++'),
      // RN Skia's and Skia's headers are not written for -Wall in someone else's target.
      GCC_WARN_INHIBIT_ALL_WARNINGS: 'YES',
      HEADER_SEARCH_PATHS: merge(settings.HEADER_SEARCH_PATHS, [
        q(src(SPIKE_DIR)),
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
        ...['hermesvm', 'CoreGraphics', 'CoreText', 'Metal', 'QuartzCore', 'CoreVideo', 'ImageIO', 'Accelerate'].map(
          (f) => q(`-framework ${f}`)
        ),
      ]),
    });
  }
}

module.exports = { addAppMapSpike };
