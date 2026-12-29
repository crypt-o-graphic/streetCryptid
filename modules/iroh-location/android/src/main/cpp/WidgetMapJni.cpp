// The Android face of the shared widget map renderer (`cpp/widget-map`), as
// `ios/widget/WidgetMapBridge.mm` is the iOS one: it keeps one engine for the process,
// hands it what the core returned for a map, and gives back a Bitmap. Called from
// `widget/WidgetMapPicture.kt`, off the main thread.
#include <jni.h>

#include <android/asset_manager.h>
#include <android/asset_manager_jni.h>
#include <android/bitmap.h>
#include <android/log.h>

#include <chrono>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include "WidgetMapRenderer.h"

namespace {

constexpr const char *kTag = "sc-widget";

std::mutex gLock;
std::unique_ptr<sc::widgetmap::Renderer> gEngine;

int64_t nowMicros() {
  return std::chrono::duration_cast<std::chrono::microseconds>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}

void logLine(const std::string &line) {
  __android_log_print(ANDROID_LOG_INFO, kTag, "map %s", line.c_str());
}

// The bundle, read where it lies. An asset stored uncompressed is a mapping of the APK, so
// the bytecode is never copied; a compressed one is inflated once, by the asset itself.
struct Bytecode {
  AAsset *asset = nullptr;
  ~Bytecode() {
    if (asset) AAsset_close(asset);
  }
};

bool startEngine(JNIEnv *env, jobject assets, jstring assetName) {
  AAssetManager *manager = AAssetManager_fromJava(env, assets);
  const char *name = env->GetStringUTFChars(assetName, nullptr);
  auto bytecode = std::make_shared<Bytecode>();
  if (manager && name) {
    bytecode->asset = AAssetManager_open(manager, name, AASSET_MODE_BUFFER);
  }
  if (name) env->ReleaseStringUTFChars(assetName, name);
  const void *data = bytecode->asset ? AAsset_getBuffer(bytecode->asset) : nullptr;
  if (!data) {
    __android_log_print(ANDROID_LOG_WARN, kTag, "map engine_failed no bundle in the assets");
    return false;
  }
  try {
    gEngine = std::make_unique<sc::widgetmap::Renderer>(
        static_cast<const uint8_t *>(data),
        static_cast<size_t>(AAsset_getLength64(bytecode->asset)), bytecode, logLine);
  } catch (const std::exception &error) {
    __android_log_print(ANDROID_LOG_WARN, kTag, "map engine_failed %s", error.what());
    return false;
  }
  return true;
}

} // namespace

extern "C" {

// Draws one map. `timings` receives the microseconds spent starting the engine (0 when
// one was running) and drawing. Returns null, and logs why, when it cannot.
JNIEXPORT jobject JNICALL
Java_com_unrealjune_irohlocation_widget_WidgetMapPicture_nativeDraw(
    JNIEnv *env, jobject, jobject assets, jstring assetName, jstring request,
    jobjectArray tiles, jlongArray timings) {
  std::lock_guard<std::mutex> guard(gLock);
  int64_t started = nowMicros();
  jlong spent[2] = {0, 0};
  if (!gEngine) {
    if (!startEngine(env, assets, assetName)) return nullptr;
    spent[0] = nowMicros() - started;
  }

  // The runtime may hold a tile past this call, and a Java array cannot be pinned that
  // long: each tile is copied once into memory the runtime's buffer owns.
  std::vector<sc::widgetmap::TileBytes> bytes;
  jsize count = tiles ? env->GetArrayLength(tiles) : 0;
  bytes.reserve(static_cast<size_t>(count));
  for (jsize i = 0; i < count; i++) {
    auto tile = static_cast<jbyteArray>(env->GetObjectArrayElement(tiles, i));
    if (!tile) continue;
    jsize length = env->GetArrayLength(tile);
    auto copy = std::make_shared<std::vector<uint8_t>>(static_cast<size_t>(length));
    env->GetByteArrayRegion(tile, 0, length, reinterpret_cast<jbyte *>(copy->data()));
    env->DeleteLocalRef(tile);
    bytes.push_back({copy->data(), copy->size(), copy});
  }

  const char *text = env->GetStringUTFChars(request, nullptr);
  std::string json = text ? text : "";
  if (text) env->ReleaseStringUTFChars(request, text);

  jobject bitmap = nullptr;
  bool locked = false;
  std::string error;
  int64_t drawStarted = nowMicros();
  bool drawn = gEngine->render(
      json, bytes,
      [&](int width, int height) -> uint8_t * {
        jclass bitmapClass = env->FindClass("android/graphics/Bitmap");
        jclass configClass = env->FindClass("android/graphics/Bitmap$Config");
        if (!bitmapClass || !configClass) return nullptr;
        jobject config = env->GetStaticObjectField(
            configClass,
            env->GetStaticFieldID(configClass, "ARGB_8888",
                                  "Landroid/graphics/Bitmap$Config;"));
        // ARGB_8888 is RGBA in memory, premultiplied: what the renderer writes.
        bitmap = env->CallStaticObjectMethod(
            bitmapClass,
            env->GetStaticMethodID(
                bitmapClass, "createBitmap",
                "(IILandroid/graphics/Bitmap$Config;)Landroid/graphics/Bitmap;"),
            width, height, config);
        if (env->ExceptionCheck()) {
          env->ExceptionClear();
          bitmap = nullptr;
        }
        if (!bitmap) return nullptr;
        AndroidBitmapInfo info = {};
        void *pixels = nullptr;
        if (AndroidBitmap_getInfo(env, bitmap, &info) != ANDROID_BITMAP_RESULT_SUCCESS ||
            info.stride != static_cast<uint32_t>(width) * 4 ||
            AndroidBitmap_lockPixels(env, bitmap, &pixels) != ANDROID_BITMAP_RESULT_SUCCESS) {
          return nullptr;
        }
        locked = true;
        return static_cast<uint8_t *>(pixels);
      },
      error);
  if (locked) AndroidBitmap_unlockPixels(env, bitmap);
  spent[1] = nowMicros() - drawStarted;
  if (timings && env->GetArrayLength(timings) >= 2) {
    env->SetLongArrayRegion(timings, 0, 2, spent);
  }
  if (!drawn || !bitmap) {
    __android_log_print(ANDROID_LOG_WARN, kTag, "map draw_failed %s", error.c_str());
    return nullptr;
  }
  return bitmap;
}

// Ends the engine, if one is running, and frees its heap. The next draw starts another.
JNIEXPORT void JNICALL
Java_com_unrealjune_irohlocation_widget_WidgetMapPicture_nativeEnd(JNIEnv *, jobject) {
  std::lock_guard<std::mutex> guard(gLock);
  gEngine.reset();
}

} // extern "C"
