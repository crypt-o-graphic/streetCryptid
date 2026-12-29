// A home screen widget's map, drawn by the app's own map raster.
//
// The app draws its map in JavaScript on Skia (`src/features/map/render`). A widget is a
// separate process with no React Native in it and about 30 MB of memory on iOS, so this
// runs that same raster on its own: a bare Hermes runtime, RN Skia's JSI wrappers over
// CPU raster Skia, and one bytecode bundle built from the app's sources
// (`src/features/map/widget/entry.ts`, `scripts/build-widget-map.sh`). There is no GPU,
// no font manager and no event loop: the raster needs none of them.
//
// Platform-neutral C++. iOS drives it from `ios/widget/WidgetMapBridge.mm`, Android from
// `android/src/main/cpp/WidgetMapJni.cpp`. What a render takes is exactly what the core hands out
// (`WidgetMap.request` and `WidgetMap.tiles`, `rust/src/widget_scene.rs`).
#pragma once

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace sc::widgetmap {

// One tile's SCG1 bytes. The renderer reads them in place; `owner` keeps them alive for
// as long as the JavaScript heap may hold a view of them, which can be past the call.
struct TileBytes {
  const uint8_t *data = nullptr;
  size_t size = 0;
  std::shared_ptr<void> owner;
};

// Where a picture's pixels go: called once with the picture's size, returns
// `width * height * 4` writable bytes (RGBA, premultiplied, rows top to bottom), or
// nullptr to refuse.
using PixelSink = std::function<uint8_t *(int width, int height)>;

using Log = std::function<void(const std::string &line)>;

class Renderer {
public:
  // Starts a runtime and loads the bundle at `bytecodePath`. Throws std::runtime_error.
  Renderer(const std::string &bytecodePath, Log log);
  // The same, from a bundle already in memory (Android maps it out of the APK's assets):
  // it is read in place, and `owner` keeps it alive for as long as the runtime runs it.
  Renderer(const uint8_t *bytecode, size_t size, std::shared_ptr<void> owner, Log log);
  // Ends the runtime and frees its heap.
  ~Renderer();
  Renderer(const Renderer &) = delete;
  Renderer &operator=(const Renderer &) = delete;

  // Draws one map and collects what the draw left behind. Returns false, with the reason
  // in `error`, when it could not be drawn. Not thread-safe: one call at a time.
  bool render(const std::string &request, const std::vector<TileBytes> &tiles,
              const PixelSink &sink, std::string &error);

private:
  struct State;
  struct Source;
  Renderer(Source source, Log log);
  std::unique_ptr<State> _state;
};

} // namespace sc::widgetmap
