#import "WidgetMapBridge.h"

#include <chrono>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include <mach/mach.h>

#include "../../cpp/widget-map/WidgetMapRenderer.h"

namespace {

std::mutex gLock;
std::unique_ptr<sc::widgetmap::Renderer> gEngine;

double nowMs() {
  return std::chrono::duration<double, std::milli>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}

task_vm_info_data_t vmInfo() {
  task_vm_info_data_t info = {};
  mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
  task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count);
  return info;
}

} // namespace

@implementation SCWidgetMapPicture {
@public
  NSData *_rgba;
  NSInteger _width;
  NSInteger _height;
  double _engineMs;
  double _drawMs;
}
@end

@implementation SCWidgetMapRenderer

+ (uint64_t)footprint {
  return vmInfo().phys_footprint;
}

+ (uint64_t)footprintPeak {
  return (uint64_t)vmInfo().ledger_phys_footprint_peak;
}

+ (void)endEngine {
  std::lock_guard<std::mutex> guard(gLock);
  gEngine.reset();
}

+ (nullable SCWidgetMapPicture *)draw:(NSString *)request
                                tiles:(NSArray<NSData *> *)tiles
                             bytecode:(NSString *)bytecodePath {
  std::lock_guard<std::mutex> guard(gLock);
  SCWidgetMapPicture *picture = [[SCWidgetMapPicture alloc] init];
  double started = nowMs();
  if (!gEngine) {
    try {
      gEngine = std::make_unique<sc::widgetmap::Renderer>(
          bytecodePath.UTF8String, [](const std::string &line) {
            NSLog(@"[sc-widget] map %s", line.c_str());
          });
    } catch (const std::exception &error) {
      NSLog(@"[sc-widget] map engine_failed %s", error.what());
      return nil;
    }
    picture->_engineMs = nowMs() - started;
  }

  std::vector<sc::widgetmap::TileBytes> bytes;
  bytes.reserve(tiles.count);
  for (NSData *tile in tiles) {
    // The runtime reads the tile in place, and may hold it past this call: it keeps the
    // NSData alive for as long as it does.
    std::shared_ptr<void> owner((void *)CFBridgingRetain(tile),
                                [](void *held) { CFRelease(held); });
    bytes.push_back(
        {static_cast<const uint8_t *>(tile.bytes), tile.length, owner});
  }

  // alloc/init, not +dataWithLength: an autoreleased buffer outlives its picture until
  // some pool drains, and a Swift concurrency thread has none of its own.
  NSMutableData *pixels = nil;
  int width = 0;
  int height = 0;
  std::string error;
  double drawStarted = nowMs();
  bool drawn = gEngine->render(
      request.UTF8String, bytes,
      [&](int w, int h) -> uint8_t * {
        width = w;
        height = h;
        pixels = [[NSMutableData alloc] initWithLength:(NSUInteger)w * h * 4];
        return static_cast<uint8_t *>(pixels.mutableBytes);
      },
      error);
  if (!drawn || !pixels) {
    NSLog(@"[sc-widget] map draw_failed %s", error.c_str());
    return nil;
  }
  picture->_rgba = pixels;
  picture->_width = width;
  picture->_height = height;
  picture->_drawMs = nowMs() - drawStarted;
  return picture;
}

@end
