// The widget's maps, drawn by the app's own map raster (`../../cpp/widget-map`).
//
// This is the iOS face of the shared renderer: it keeps one engine for the process, hands
// it what the core returned for a map (`WidgetMap.request`, `WidgetMap.tiles`), and gives
// back pixels. The engine is a Hermes runtime with the map bundle loaded; it is started
// by the first draw and ended by `+endEngine`, which a widget calls when a pass is done
// so that the runtime's heap is not carried between passes.
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// One drawn map: `width * height * 4` bytes of RGBA, premultiplied and opaque, rows top
/// to bottom.
@interface SCWidgetMapPicture : NSObject
@property(nonatomic, readonly) NSData *rgba;
@property(nonatomic, readonly) NSInteger width;
@property(nonatomic, readonly) NSInteger height;
/// Milliseconds spent starting the engine for this draw (0 when one was running) and
/// drawing.
@property(nonatomic, readonly) double engineMs;
@property(nonatomic, readonly) double drawMs;
@end

@interface SCWidgetMapRenderer : NSObject
/// Draws one map from the core's request and tiles with the bundle at `bytecodePath`.
/// One draw at a time, whichever thread asks. Returns nil, and logs why, when it cannot.
+ (nullable SCWidgetMapPicture *)draw:(NSString *)request
                                tiles:(NSArray<NSData *> *)tiles
                             bytecode:(NSString *)bytecodePath;
/// Ends the engine, if one is running, and frees its heap. The next draw starts another.
+ (void)endEngine;
/// What iOS's memory limit counts for this process (`phys_footprint`), in bytes, and the
/// most it has ever been.
+ (uint64_t)footprint;
+ (uint64_t)footprintPeak;
@end

NS_ASSUME_NONNULL_END
