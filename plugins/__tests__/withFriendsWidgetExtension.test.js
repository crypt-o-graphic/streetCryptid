const withLocationPushExtension = require('../withLocationPushExtension');
const withFriendsWidgetExtension = require('../withFriendsWidgetExtension');

describe('withFriendsWidgetExtension', () => {
  const base = () => ({
    name: 'streetCryptid',
    slug: 'streetcryptid',
    version: '1.2.3',
    ios: { bundleIdentifier: 'com.example.app' },
  });
  it('joins the one App Group the push extension is in, as a second extension', () => {
    const config = withFriendsWidgetExtension(withLocationPushExtension(base()));
    expect(config.extra.eas.build.experimental.ios.appExtensions).toEqual([
      {
        targetName: 'LocationPush',
        bundleIdentifier: 'com.example.app.LocationPush',
        entitlements: { 'com.apple.security.application-groups': ['group.com.example.app'] },
      },
      {
        targetName: 'FriendsWidget',
        bundleIdentifier: 'com.example.app.FriendsWidget',
        entitlements: { 'com.apple.security.application-groups': ['group.com.example.app'] },
      },
    ]);
  });
});

describe('the widget map renderer in the Xcode project', () => {
  const xcode = require('xcode');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { addMapRenderer } = withFriendsWidgetExtension;

  // The least of a project the plugin works on: the widget target with a sources phase, a
  // group of its name and one build configuration.
  const PROJECT = `// !$*UTF8*$!
{
	archiveVersion = 1;
	classes = {
	};
	objectVersion = 54;
	objects = {

/* Begin PBXBuildFile section */
/* End PBXBuildFile section */

/* Begin PBXFileReference section */
		AA0000000000000000000001 /* FriendsWidget.appex */ = {isa = PBXFileReference; explicitFileType = "wrapper.app-extension"; includeInIndex = 0; path = FriendsWidget.appex; sourceTree = BUILT_PRODUCTS_DIR; };
/* End PBXFileReference section */

/* Begin PBXGroup section */
		AA0000000000000000000002 = {
			isa = PBXGroup;
			children = (
				AA0000000000000000000003 /* FriendsWidget */,
			);
			sourceTree = "<group>";
		};
		AA0000000000000000000003 /* FriendsWidget */ = {
			isa = PBXGroup;
			children = (
			);
			name = FriendsWidget;
			path = FriendsWidget;
			sourceTree = "<group>";
		};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
		AA0000000000000000000004 /* FriendsWidget */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = AA0000000000000000000007 /* Build configuration list for PBXNativeTarget "FriendsWidget" */;
			buildPhases = (
				AA0000000000000000000005 /* Sources */,
			);
			buildRules = (
			);
			dependencies = (
			);
			name = "FriendsWidget";
			productName = "FriendsWidget";
			productReference = AA0000000000000000000001 /* FriendsWidget.appex */;
			productType = "com.apple.product-type.app-extension";
		};
/* End PBXNativeTarget section */

/* Begin PBXProject section */
		AA0000000000000000000009 /* Project object */ = {
			isa = PBXProject;
			buildConfigurationList = AA0000000000000000000007 /* Build configuration list for PBXNativeTarget "FriendsWidget" */;
			compatibilityVersion = "Xcode 3.2";
			mainGroup = AA0000000000000000000002;
			projectDirPath = "";
			projectRoot = "";
			targets = (
				AA0000000000000000000004 /* FriendsWidget */,
			);
		};
/* End PBXProject section */

/* Begin PBXSourcesBuildPhase section */
		AA0000000000000000000005 /* Sources */ = {
			isa = PBXSourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXSourcesBuildPhase section */

/* Begin XCBuildConfiguration section */
		AA0000000000000000000006 /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				OTHER_LDFLAGS = (
					"$(inherited)",
					"-liroh_location",
				);
				PRODUCT_NAME = "FriendsWidget";
				SWIFT_OBJC_BRIDGING_HEADER = "$(SRCROOT)/../modules/iroh-location/ios/generated/iroh_locationFFI.h";
			};
			name = Release;
		};
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
		AA0000000000000000000007 /* Build configuration list for PBXNativeTarget "FriendsWidget" */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				AA0000000000000000000006 /* Release */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Release;
		};
/* End XCConfigurationList section */
	};
	rootObject = AA0000000000000000000009 /* Project object */;
}
`;

  const open = (text) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'widget-plugin-'));
    const file = path.join(dir, 'project.pbxproj');
    fs.writeFileSync(file, text);
    return xcode.project(file).parseSync();
  };
  const context = { projectRoot: '/repo', platformProjectRoot: '/repo/ios' };
  const settingsOf = (project) =>
    Object.values(project.pbxXCBuildConfigurationSection()).find((c) => c.buildSettings)
      .buildSettings;
  const scriptsOf = (project) =>
    Object.entries(project.hash.project.objects.PBXShellScriptBuildPhase ?? {})
      .filter(([key]) => !key.endsWith('_comment'))
      .map(([, phase]) => phase);

  it('compiles the bridge and the shared renderer, and builds the bundle with the pod’s hermesc', () => {
    const project = open(PROJECT);
    addMapRenderer(project, context);

    const sources = Object.values(project.hash.project.objects.PBXSourcesBuildPhase).find(
      (phase) => phase.files
    );
    expect(sources.files.map((file) => file.comment)).toEqual([
      'WidgetMapBridge.mm in Sources',
      'WidgetMapRenderer.cpp in Sources',
    ]);
    const references = Object.values(project.pbxFileReferenceSection()).filter(
      (file) => typeof file === 'object' && /Widget(MapBridge|MapRenderer)/.test(file.path)
    );
    expect(references.map((file) => [file.path, file.lastKnownFileType]).sort()).toEqual([
      ['"../modules/iroh-location/cpp/widget-map/WidgetMapRenderer.cpp"', 'sourcecode.cpp.cpp'],
      ['"../modules/iroh-location/ios/widget/WidgetMapBridge.mm"', 'sourcecode.cpp.objcpp'],
    ]);

    const [script] = scriptsOf(project);
    expect(script.name).toBe('"Compile the widget map"');
    expect(script.alwaysOutOfDate).toBe(1);
    // The compiler that came with the Hermes the extension links, and the product itself.
    expect(script.shellScript).toContain('$SRCROOT/../scripts/build-widget-map.sh');
    expect(script.shellScript).toContain('$SRCROOT/Pods/hermes-engine/destroot/bin/hermesc');
    expect(script.shellScript).toContain(
      '$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/widget-map.hbc'
    );
    // CocoaPods' project parser ends a string at a backslash before a line end.
    expect(script.shellScript).not.toMatch(/\n|\\\s/);

    const settings = settingsOf(project);
    expect(settings.SWIFT_OBJC_BRIDGING_HEADER).toBe(
      '"$(SRCROOT)/../modules/iroh-location/ios/widget/FriendsWidget-Bridging.h"'
    );
    expect(settings.OTHER_LDFLAGS).toEqual(
      expect.arrayContaining(['"-liroh_location"', '"-lskia"', '"-lsvg"', '"-framework hermesvm"'])
    );
    expect(settings['"FRAMEWORK_SEARCH_PATHS[sdk=iphoneos*]"'].join(' ')).toContain(
      'hermesvm.xcframework/ios-arm64"'
    );
    expect(settings['"LIBRARY_SEARCH_PATHS[sdk=iphonesimulator*]"'].join(' ')).toContain(
      'libskia.xcframework/ios-arm64_arm64e_x86_64-simulator'
    );
    // Hermes is the app's copy, loaded at run time: nothing embeds a second one.
    expect(project.hash.project.objects.PBXCopyFilesBuildPhase).toBeUndefined();
  });

  it('changes nothing the second time, and writes a project that still parses', () => {
    const project = open(PROJECT);
    addMapRenderer(project, context);
    const once = project.writeSync();
    addMapRenderer(project, context);
    expect(project.writeSync()).toBe(once);
    const again = open(once);
    expect(scriptsOf(again)).toHaveLength(1);
    expect(settingsOf(again).CLANG_CXX_LANGUAGE_STANDARD).toBe('"c++20"');
  });

  it('keeps no compiled bundle in the repository', () => {
    const tracked = require('child_process')
      .execFileSync('git', ['ls-files', '*.hbc'], { cwd: path.join(__dirname, '..', '..') })
      .toString();
    expect(tracked).toBe('');
  });
});
