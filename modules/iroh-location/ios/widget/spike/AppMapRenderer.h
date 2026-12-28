// SPIKE (branch spike/widget-app-render): the app's own map raster inside the widget
// extension — bare Hermes + RN Skia's JSI bindings on CPU raster Skia, no React Native.
// A measurement, not the product. See AppMapRenderer.mm.
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// One rendered picture: tightly packed RGBA8888 (opaque), `width * height * 4` bytes.
@interface SCAppMapPicture : NSObject
@property(nonatomic, readonly) NSData *rgba;
@property(nonatomic, readonly) NSInteger width;
@property(nonatomic, readonly) NSInteger height;
/// Milliseconds: creating Hermes + installing SkiaApi + loading the bytecode (0 when reused).
@property(nonatomic, readonly) double engineInitMs;
@property(nonatomic, readonly) double renderMs;
/// `phys_footprint` after engine init and after the render (pixels copied out, JS heap collected).
@property(nonatomic, readonly) uint64_t footprintAfterInit;
@property(nonatomic, readonly) uint64_t footprintAfterRender;
@property(nonatomic, readonly) BOOL engineReused;
@end

@interface SCAppMapRenderer : NSObject
/// Draws the fixed spike case found in `resourceDir` (app-map.hbc, app-map-case.json and its
/// tiles). The engine is created on first use and kept for the life of the process.
/// Serialized; returns nil and logs on failure.
+ (nullable SCAppMapPicture *)renderFrom:(NSString *)resourceDir dark:(BOOL)dark;
/// `phys_footprint` of this process (what iOS's memory limit counts), bytes.
+ (uint64_t)footprint;
/// The kernel's lifetime peak of the same (`ledger_phys_footprint_peak`), bytes.
+ (uint64_t)footprintPeak;
@end

NS_ASSUME_NONNULL_END
