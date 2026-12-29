#include "WidgetMapRenderer.h"

#include <cstdio>
#include <stdexcept>
#include <utility>

#include <hermes/hermes.h>
#include <jsi/instrumentation.h>
#include <jsi/jsi.h>

#include <ReactCommon/CallInvoker.h>

#include "rnskia/RNSkPlatformContext.h"

#include "WidgetSkApi.h"

#include "include/core/SkFontMgr.h"
#include "include/core/SkImage.h"
#include "include/core/SkSurface.h"

// RN Skia's few translation units behind the wrappers above, compiled here so that a
// target needs this one source file and no part of the RN Skia pod.
#include "api/JsiSkDispatcher.cpp"
#include "api/third_party/CSSColorParser.cpp"
#include "api/third_party/base64.cpp"
#include "jsi/JSICache.cpp"
#include "jsi/JsiPromises.cpp"
#include "jsi/Promise.cpp"

using namespace facebook;

namespace sc::widgetmap {
namespace {

// The raster schedules nothing: every call it makes returns before `render` does.
class NoCallInvoker : public react::CallInvoker {
public:
  void invokeAsync(react::CallFunc &&) noexcept override {}
  void invokeSync(react::CallFunc &&) override {}
};

// Skia for a process with no GPU, no view and no fonts: an offscreen surface is CPU
// memory, and everything that would need a device says it has none.
class CpuPlatformContext : public RNSkia::RNSkPlatformContext {
public:
  explicit CpuPlatformContext(Log log)
      : RNSkPlatformContext(std::make_shared<NoCallInvoker>(), 2.0f),
        _log(std::move(log)) {}
  void runOnMainThread(std::function<void()> func) override { func(); }
  sk_sp<SkImage> takeScreenshotFromViewTag(size_t) override { return nullptr; }
  void performStreamOperation(
      const std::string &,
      const std::function<void(std::unique_ptr<SkStreamAsset>)> &) override {}
  void raiseError(const std::exception &err) override {
    _log(std::string("skia: ") + err.what());
  }
  sk_sp<SkSurface> makeOffscreenSurface(int width, int height, bool) override {
    return SkSurfaces::Raster(SkImageInfo::MakeN32Premul(width, height));
  }
  sk_sp<SkImage> makeImageFromNativeBuffer(void *) override { return nullptr; }
  sk_sp<SkImage> makeImageFromNativeTexture(const RNSkia::TextureInfo &, int,
                                            int, bool) override {
    return nullptr;
  }
  const RNSkia::TextureInfo getTexture(sk_sp<SkSurface>) override { return {}; }
  const RNSkia::TextureInfo getTexture(sk_sp<SkImage>) override { return {}; }
  GrDirectContext *getDirectContext() override { return nullptr; }
  void releaseNativeBuffer(uint64_t) override {}
  uint64_t makeNativeBuffer(sk_sp<SkImage>) override { return 0; }
  uint64_t makeTestNativeBuffer(int, int) override { return 0; }
  std::shared_ptr<RNSkia::RNSkVideo> createVideo(const std::string &) override {
    return nullptr;
  }
  sk_sp<SkFontMgr> createFontMgr() override { return SkFontMgr::RefEmpty(); }

private:
  Log _log;
};

// A tile's bytes as an ArrayBuffer, without a copy. JavaScript only reads them
// (`tiles/scg1.ts` wraps typed arrays around the buffer).
class TileBuffer : public jsi::MutableBuffer {
public:
  explicit TileBuffer(TileBytes tile) : _tile(std::move(tile)) {}
  size_t size() const override { return _tile.size; }
  uint8_t *data() override { return const_cast<uint8_t *>(_tile.data); }

private:
  TileBytes _tile;
};

class FileBuffer : public jsi::Buffer {
public:
  explicit FileBuffer(const std::string &path) {
    FILE *file = fopen(path.c_str(), "rb");
    if (!file) throw std::runtime_error("cannot open " + path);
    fseek(file, 0, SEEK_END);
    long length = ftell(file);
    fseek(file, 0, SEEK_SET);
    _bytes.resize(length > 0 ? static_cast<size_t>(length) : 0);
    size_t got = _bytes.empty() ? 0 : fread(_bytes.data(), 1, _bytes.size(), file);
    fclose(file);
    if (got != _bytes.size() || _bytes.empty()) {
      throw std::runtime_error("cannot read " + path);
    }
  }
  size_t size() const override { return _bytes.size(); }
  const uint8_t *data() const override { return _bytes.data(); }

private:
  std::vector<uint8_t> _bytes;
};

// A bundle someone else holds in memory, run where it is.
class HeldBuffer : public jsi::Buffer {
public:
  HeldBuffer(const uint8_t *data, size_t size, std::shared_ptr<void> owner)
      : _data(data), _size(size), _owner(std::move(owner)) {}
  size_t size() const override { return _size; }
  const uint8_t *data() const override { return _data; }

private:
  const uint8_t *_data;
  size_t _size;
  std::shared_ptr<void> _owner;
};

} // namespace

struct Renderer::State {
  // Declared before the runtime so that it outlives it: host objects still alive when the
  // runtime goes hold the context.
  std::shared_ptr<CpuPlatformContext> platform;
  std::unique_ptr<facebook::hermes::HermesRuntime> runtime;
  Log log;
};

struct Renderer::Source {
  std::shared_ptr<const jsi::Buffer> bytecode;
};

Renderer::Renderer(const std::string &bytecodePath, Log log)
    : Renderer(Source{std::make_shared<FileBuffer>(bytecodePath)}, std::move(log)) {}

Renderer::Renderer(const uint8_t *bytecode, size_t size, std::shared_ptr<void> owner,
                   Log log)
    : Renderer(Source{std::make_shared<HeldBuffer>(bytecode, size, std::move(owner))},
               std::move(log)) {}

Renderer::Renderer(Source source, Log log) : _state(std::make_unique<State>()) {
  _state->log = log;
  _state->platform = std::make_shared<CpuPlatformContext>(log);
  _state->runtime = facebook::hermes::makeHermesRuntime(
      ::hermes::vm::RuntimeConfig::Builder().withES6Proxy(false).build());
  jsi::Runtime &rt = *_state->runtime;
  try {
    rt.global().setProperty(
        rt, "SkiaApi",
        RNSkia::makeJsiObject(
            rt, std::make_shared<RNSkia::WidgetSkApi>(_state->platform)));
    jsi::Object host(rt);
    host.setProperty(
        rt, "log",
        jsi::Function::createFromHostFunction(
            rt, jsi::PropNameID::forAscii(rt, "log"), 1,
            [log](jsi::Runtime &r, const jsi::Value &, const jsi::Value *args,
                  size_t count) -> jsi::Value {
              std::string line;
              for (size_t i = 0; i < count; i++) {
                line += (i ? " " : "") + args[i].toString(r).utf8(r);
              }
              log("js: " + line);
              return jsi::Value::undefined();
            }));
    rt.global().setProperty(rt, "__scWidgetHost", host);
    rt.evaluateJavaScript(source.bytecode, "widget-map.hbc");
  } catch (const jsi::JSError &error) {
    throw std::runtime_error(error.getMessage() + "\n" + error.getStack());
  }
}

Renderer::~Renderer() = default;

bool Renderer::render(const std::string &request,
                      const std::vector<TileBytes> &tiles,
                      const PixelSink &sink, std::string &error) {
  jsi::Runtime &rt = *_state->runtime;
  bool drawn = false;
  try {
    jsi::Array buffers(rt, tiles.size());
    for (size_t i = 0; i < tiles.size(); i++) {
      buffers.setValueAtIndex(
          rt, i, jsi::ArrayBuffer(rt, std::make_shared<TileBuffer>(tiles[i])));
    }
    jsi::Object picture =
        rt.global()
            .getPropertyAsFunction(rt, "__scRenderWidgetMap")
            .call(rt, jsi::String::createFromUtf8(rt, request), buffers)
            .asObject(rt);
    jsi::Object wrapper = picture.getPropertyAsObject(rt, "image");
    {
      sk_sp<SkImage> image =
          RNSkia::getJsiObject<RNSkia::JsiSkImage>(rt, jsi::Value(rt, wrapper))
              ->getObject();
      int x = static_cast<int>(picture.getProperty(rt, "x").asNumber());
      int y = static_cast<int>(picture.getProperty(rt, "y").asNumber());
      int width = static_cast<int>(picture.getProperty(rt, "width").asNumber());
      int height = static_cast<int>(picture.getProperty(rt, "height").asNumber());
      if (!image || width <= 0 || height <= 0 || x < 0 || y < 0 ||
          x + width > image->width() || y + height > image->height()) {
        error = "the picture does not hold the view";
      } else if (uint8_t *pixels = sink(width, height)) {
        SkImageInfo info = SkImageInfo::Make(
            width, height, kRGBA_8888_SkColorType, kPremul_SkAlphaType);
        drawn = image->readPixels(nullptr, info, pixels, info.minRowBytes(), x, y);
        if (!drawn) error = "the pixels could not be read";
      } else {
        error = "no room for the pixels";
      }
    }
    // The picture is ours to release: Hermes sees a few bytes where Skia holds a bitmap.
    wrapper.getPropertyAsFunction(rt, "dispose").callWithThis(rt, wrapper);
  } catch (const jsi::JSError &e) {
    error = e.getMessage() + "\n" + e.getStack();
  } catch (const std::exception &e) {
    error = e.what();
  }
  // Everything a draw made is garbage now, the tiles' buffers included. Collect it here
  // rather than whenever Hermes next feels the need, which in a widget may be never.
  try {
    rt.instrumentation().collectGarbage("widget-map");
  } catch (...) {
  }
  return drawn;
}

} // namespace sc::widgetmap
