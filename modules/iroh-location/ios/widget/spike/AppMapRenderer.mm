// SPIKE (branch spike/widget-app-render). The app's region raster, run in this process on a
// bare Hermes runtime with RN Skia's own JSI wrappers over CPU raster Skia.
//
// Behaviour that differs from the app, on purpose:
// - `makeOffscreenSurface` is a CPU raster surface, and there is no GPU context.
// - no font manager (the region raster draws no text).
// - the bundle swaps `render/offscreen.ts` for a twin that skips `makeNonTextureImage`.
#import "AppMapRenderer.h"

#include <chrono>
#include <fstream>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include <mach/mach.h>
#include <sys/stat.h>

#include <hermes/hermes.h>
#include <jsi/instrumentation.h>
#include <jsi/jsi.h>

#include <ReactCommon/CallInvoker.h>

#include "rnskia/RNSkPlatformContext.h"

#include "SlimSkApi.h"

#include "include/core/SkFontMgr.h"
#include "include/core/SkImage.h"
#include "include/core/SkSurface.h"

// RN Skia's few translation units, compiled here so the target needs one source file.
#include "api/JsiSkDispatcher.cpp"
#include "jsi/JSICache.cpp"
#include "jsi/JsiPromises.cpp"
#include "jsi/Promise.cpp"
#include "api/third_party/CSSColorParser.cpp"
#include "api/third_party/base64.cpp"

using namespace facebook;

namespace {

struct Mem {
  uint64_t footprint = 0;
  uint64_t peak = 0;
};

Mem readMem() {
  task_vm_info_data_t info;
  mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
  Mem m;
  if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count) ==
      KERN_SUCCESS) {
    m.footprint = info.phys_footprint;
    m.peak = (uint64_t)info.ledger_phys_footprint_peak;
  }
  return m;
}

double nowMs() {
  return std::chrono::duration<double, std::milli>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}

class DroppingCallInvoker : public react::CallInvoker {
public:
  void invokeAsync(react::CallFunc &&) noexcept override {}
  void invokeSync(react::CallFunc &&) override {}
};

class CpuPlatformContext : public RNSkia::RNSkPlatformContext {
public:
  CpuPlatformContext()
      : RNSkPlatformContext(std::make_shared<DroppingCallInvoker>(), 3.0f) {}
  void runOnMainThread(std::function<void()> func) override { func(); }
  sk_sp<SkImage> takeScreenshotFromViewTag(size_t) override { return nullptr; }
  void performStreamOperation(
      const std::string &,
      const std::function<void(std::unique_ptr<SkStreamAsset>)> &) override {}
  void raiseError(const std::exception &err) override {
    NSLog(@"[sc-widget] app-map skia error: %s", err.what());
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
};

class MallocBuffer : public jsi::MutableBuffer {
public:
  explicit MallocBuffer(size_t n) : _size(n) {
    _data = (uint8_t *)malloc(n ? n : 1);
  }
  ~MallocBuffer() override { free(_data); }
  size_t size() const override { return _size; }
  uint8_t *data() override { return _data; }

private:
  uint8_t *_data;
  size_t _size;
};

class VectorBuffer : public jsi::Buffer {
public:
  explicit VectorBuffer(std::vector<uint8_t> d) : _d(std::move(d)) {}
  size_t size() const override { return _d.size(); }
  const uint8_t *data() const override { return _d.data(); }

private:
  std::vector<uint8_t> _d;
};

std::vector<uint8_t> slurp(const std::string &path) {
  std::ifstream f(path, std::ios::binary);
  if (!f) throw std::runtime_error("cannot open " + path);
  return std::vector<uint8_t>((std::istreambuf_iterator<char>(f)),
                              std::istreambuf_iterator<char>());
}

struct Engine {
  std::unique_ptr<facebook::hermes::HermesRuntime> runtime;
  std::shared_ptr<CpuPlatformContext> platform;
};

std::mutex gLock;
Engine *gEngine = nullptr;

Engine *makeEngine(const std::string &dir) {
  auto engine = new Engine();
  engine->runtime = facebook::hermes::makeHermesRuntime(
      ::hermes::vm::RuntimeConfig::Builder().withES6Proxy(false).build());
  jsi::Runtime &rt = *engine->runtime;
  engine->platform = std::make_shared<CpuPlatformContext>();
  rt.global().setProperty(
      rt, "SkiaApi",
      RNSkia::makeJsiObject(
          rt, std::make_shared<RNSkia::SlimSkApi>(engine->platform)));

  jsi::Object h(rt);
  auto fn = [&](const char *name, unsigned argc, jsi::HostFunctionType f) {
    h.setProperty(rt, name,
                  jsi::Function::createFromHostFunction(
                      rt, jsi::PropNameID::forAscii(rt, name), argc,
                      std::move(f)));
  };
  fn("log", 1, [](jsi::Runtime &r, const jsi::Value &, const jsi::Value *a,
                  size_t n) -> jsi::Value {
    std::string s;
    for (size_t i = 0; i < n; i++)
      s += (i ? " " : "") + a[i].toString(r).utf8(r);
    NSLog(@"[sc-widget] app-map js: %s", s.c_str());
    return jsi::Value::undefined();
  });
  fn("readFile", 1, [](jsi::Runtime &r, const jsi::Value &, const jsi::Value *a,
                       size_t) -> jsi::Value {
    std::string path = a[0].getString(r).utf8(r);
    struct stat st;
    if (stat(path.c_str(), &st) != 0) throw jsi::JSError(r, "cannot stat " + path);
    auto buf = std::make_shared<MallocBuffer>((size_t)st.st_size);
    FILE *f = fopen(path.c_str(), "rb");
    if (!f) throw jsi::JSError(r, "cannot open " + path);
    size_t got = fread(buf->data(), 1, (size_t)st.st_size, f);
    fclose(f);
    if (got != (size_t)st.st_size) throw jsi::JSError(r, "short read " + path);
    return jsi::ArrayBuffer(r, std::move(buf));
  });
  fn("readText", 1, [](jsi::Runtime &r, const jsi::Value &, const jsi::Value *a,
                       size_t) -> jsi::Value {
    auto d = slurp(a[0].getString(r).utf8(r));
    return jsi::String::createFromUtf8(r, d.data(), d.size());
  });
  fn("wallMs", 0, [](jsi::Runtime &, const jsi::Value &, const jsi::Value *,
                     size_t) -> jsi::Value { return jsi::Value(nowMs()); });
  rt.global().setProperty(rt, "__h", h);

  rt.evaluateJavaScript(
      std::make_shared<VectorBuffer>(slurp(dir + "/app-map.hbc")), "app-map.hbc");
  return engine;
}

} // namespace

@implementation SCAppMapPicture {
@public
  NSData *_rgba;
  NSInteger _width;
  NSInteger _height;
  double _engineInitMs;
  double _renderMs;
  uint64_t _footprintAfterInit;
  uint64_t _footprintAfterRender;
  BOOL _engineReused;
}
@end

@implementation SCAppMapRenderer

+ (uint64_t)footprint {
  return readMem().footprint;
}

+ (uint64_t)footprintPeak {
  return readMem().peak;
}

+ (nullable SCAppMapPicture *)renderFrom:(NSString *)resourceDir dark:(BOOL)dark {
  std::lock_guard<std::mutex> guard(gLock);
  std::string dir = resourceDir.UTF8String;
  SCAppMapPicture *out = [[SCAppMapPicture alloc] init];
  try {
    double t0 = nowMs();
    out->_engineReused = gEngine != nullptr;
    if (!gEngine) gEngine = makeEngine(dir);
    out->_engineInitMs = out->_engineReused ? 0 : nowMs() - t0;
    out->_footprintAfterInit = readMem().footprint;

    jsi::Runtime &rt = *gEngine->runtime;
    double t1 = nowMs();
    {
      jsi::Value result = rt.global()
                              .getPropertyAsFunction(rt, "__scRender")
                              .call(rt, jsi::String::createFromUtf8(rt, dir),
                                    jsi::Value((bool)dark));
      auto wrapper = RNSkia::getJsiObject<RNSkia::JsiSkImage>(rt, result);
      sk_sp<SkImage> image = wrapper->getObject();
      SkImageInfo info = SkImageInfo::Make(image->width(), image->height(),
                                           kRGBA_8888_SkColorType,
                                           kPremul_SkAlphaType);
      // alloc/init, not +dataWithLength: an autoreleased buffer would outlive its picture
      // until some pool drains, and a Swift concurrency thread has none of its own.
      NSMutableData *pixels =
          [[NSMutableData alloc] initWithLength:info.computeMinByteSize()];
      if (!image->readPixels(nullptr, info, pixels.mutableBytes,
                             info.minRowBytes(), 0, 0)) {
        throw std::runtime_error("readPixels failed");
      }
      out->_rgba = pixels;
      out->_width = image->width();
      out->_height = image->height();
      image.reset();
      jsi::Object object = result.asObject(rt);
      object.getPropertyAsFunction(rt, "dispose").callWithThis(rt, object);
    }
    // Everything the render made is garbage now; collect it before the next measurement.
    rt.instrumentation().collectGarbage("app-map");
    out->_renderMs = nowMs() - t1;
    out->_footprintAfterRender = readMem().footprint;
    return out;
  } catch (const jsi::JSError &e) {
    NSLog(@"[sc-widget] app-map JS error: %s\n%s", e.getMessage().c_str(),
          e.getStack().c_str());
  } catch (const std::exception &e) {
    NSLog(@"[sc-widget] app-map error: %s", e.what());
  }
  return nil;
}

@end
