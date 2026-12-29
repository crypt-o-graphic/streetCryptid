// RN Skia's `Skia` object, holding only what the app's map raster calls.
//
// RN Skia's own JsiSkApi installs every factory it has (fonts, paragraphs, SVG, video,
// animated images…), and each one drags its part of Skia into the binary. A widget draws
// one thing, the region raster (`src/features/map/render/region-shader.ts`), and that
// calls thirteen entry points. The wrappers behind them are RN Skia's, unmodified; only
// this top-level object is ours. A raster change that reaches for another `Skia.*` fails
// in the widget with "undefined is not a function": add it here.
#pragma once
#include <memory>

#include "rnskia/RNSkPlatformContext.h"

#include "JsiSkNativeObjects.h"

#include "JsiSkColor.h"
#include "JsiSkDataFactory.h"
#include "JsiSkImage.h"
#include "JsiSkImageFactory.h"
#include "JsiSkMaskFilter.h"
#include "JsiSkMaskFilterFactory.h"
#include "JsiSkMatrix.h"
#include "JsiSkPaint.h"
#include "JsiSkPath.h"
#include "JsiSkPathBuilder.h"
#include "JsiSkPathBuilderFactory.h"
#include "JsiSkPathEffect.h"
#include "JsiSkPathEffectFactory.h"
#include "JsiSkPathFactory.h"
#include "JsiSkPictureRecorder.h"
#include "JsiSkRect.h"
#include "JsiSkRuntimeEffect.h"
#include "JsiSkRuntimeEffectFactory.h"
#include "JsiSkSurfaceFactory.h"

namespace RNSkia {
namespace jsi = facebook::jsi;

class WidgetSkApi : public JsiSkNativeObject<WidgetSkApi> {
public:
  static constexpr const char *CLASS_NAME = "Api";
  size_t getMemoryPressure() override { return 8192; }

  explicit WidgetSkApi(const std::shared_ptr<RNSkPlatformContext> &context)
      : JsiSkNativeObject<WidgetSkApi>(context),
        _imageFactory(std::make_shared<JsiSkImageFactory>(context)),
        _dataFactory(std::make_shared<JsiSkDataFactory>(context)),
        _pathEffectFactory(std::make_shared<JsiSkPathEffectFactory>(context)),
        _pathFactory(std::make_shared<JsiSkPathFactory>(context)),
        _pathBuilderFactory(std::make_shared<JsiSkPathBuilderFactory>(context)),
        _maskFilterFactory(std::make_shared<JsiSkMaskFilterFactory>(context)),
        _runtimeEffectFactory(
            std::make_shared<JsiSkRuntimeEffectFactory>(context)),
        _surfaceFactory(std::make_shared<JsiSkSurfaceFactory>(context)) {}

  JSI_HOST_FUNCTION(Paint) {
    return JsiSkPaint::createCtor(getContext())(runtime, thisValue, arguments,
                                                count);
  }
  JSI_HOST_FUNCTION(Matrix) {
    return JsiSkMatrix::createCtor(getContext())(runtime, thisValue, arguments,
                                                 count);
  }
  JSI_HOST_FUNCTION(XYWHRect) {
    return JsiSkRect::createCtor(getContext())(runtime, thisValue, arguments,
                                               count);
  }
  JSI_HOST_FUNCTION(PictureRecorder) {
    return JsiSkPictureRecorder::createCtor(getContext())(runtime, thisValue,
                                                          arguments, count);
  }
  JSI_HOST_FUNCTION(Color) {
    return JsiSkColor::createCtor()(runtime, thisValue, arguments, count);
  }

  std::shared_ptr<JsiSkImageFactory> getImageFactory() { return _imageFactory; }
  std::shared_ptr<JsiSkDataFactory> getDataFactory() { return _dataFactory; }
  std::shared_ptr<JsiSkPathEffectFactory> getPathEffectFactory() {
    return _pathEffectFactory;
  }
  std::shared_ptr<JsiSkPathFactory> getPathFactory() { return _pathFactory; }
  std::shared_ptr<JsiSkPathBuilderFactory> getPathBuilderFactory() {
    return _pathBuilderFactory;
  }
  std::shared_ptr<JsiSkMaskFilterFactory> getMaskFilterFactory() {
    return _maskFilterFactory;
  }
  std::shared_ptr<JsiSkRuntimeEffectFactory> getRuntimeEffectFactory() {
    return _runtimeEffectFactory;
  }
  std::shared_ptr<JsiSkSurfaceFactory> getSurfaceFactory() {
    return _surfaceFactory;
  }

  static void definePrototype(jsi::Runtime &runtime, jsi::Object &prototype) {
    installHostMethod(runtime, prototype, "Paint", &WidgetSkApi::Paint);
    installHostMethod(runtime, prototype, "Matrix", &WidgetSkApi::Matrix);
    installHostMethod(runtime, prototype, "XYWHRect", &WidgetSkApi::XYWHRect);
    installHostMethod(runtime, prototype, "PictureRecorder",
                      &WidgetSkApi::PictureRecorder);
    installHostMethod(runtime, prototype, "Color", &WidgetSkApi::Color);
    installGetter(runtime, prototype, "Image", &WidgetSkApi::getImageFactory);
    installGetter(runtime, prototype, "Data", &WidgetSkApi::getDataFactory);
    installGetter(runtime, prototype, "PathEffect",
                  &WidgetSkApi::getPathEffectFactory);
    installGetter(runtime, prototype, "Path", &WidgetSkApi::getPathFactory);
    installGetter(runtime, prototype, "PathBuilder",
                  &WidgetSkApi::getPathBuilderFactory);
    installGetter(runtime, prototype, "MaskFilter",
                  &WidgetSkApi::getMaskFilterFactory);
    installGetter(runtime, prototype, "RuntimeEffect",
                  &WidgetSkApi::getRuntimeEffectFactory);
    installGetter(runtime, prototype, "Surface", &WidgetSkApi::getSurfaceFactory);
  }

private:
  std::shared_ptr<JsiSkImageFactory> _imageFactory;
  std::shared_ptr<JsiSkDataFactory> _dataFactory;
  std::shared_ptr<JsiSkPathEffectFactory> _pathEffectFactory;
  std::shared_ptr<JsiSkPathFactory> _pathFactory;
  std::shared_ptr<JsiSkPathBuilderFactory> _pathBuilderFactory;
  std::shared_ptr<JsiSkMaskFilterFactory> _maskFilterFactory;
  std::shared_ptr<JsiSkRuntimeEffectFactory> _runtimeEffectFactory;
  std::shared_ptr<JsiSkSurfaceFactory> _surfaceFactory;
};
} // namespace RNSkia
