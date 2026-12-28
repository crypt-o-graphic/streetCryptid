// THROWAWAY: a cut-down twin of RN Skia's JsiSkApi that installs only what the map's
// region raster calls (see `grep Skia\. out/bundle.js`). Uses RN Skia's own, unmodified
// wrapper headers; only the top-level Api object is replaced. For the binary-size question.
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

class SlimSkApi : public JsiSkNativeObject<SlimSkApi> {
public:
  static constexpr const char *CLASS_NAME = "Api";
  size_t getMemoryPressure() override { return 8192; }

  explicit SlimSkApi(const std::shared_ptr<RNSkPlatformContext> &context)
      : JsiSkNativeObject<SlimSkApi>(context),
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
    installHostMethod(runtime, prototype, "Paint", &SlimSkApi::Paint);
    installHostMethod(runtime, prototype, "Matrix", &SlimSkApi::Matrix);
    installHostMethod(runtime, prototype, "XYWHRect", &SlimSkApi::XYWHRect);
    installHostMethod(runtime, prototype, "PictureRecorder",
                      &SlimSkApi::PictureRecorder);
    installHostMethod(runtime, prototype, "Color", &SlimSkApi::Color);
    installGetter(runtime, prototype, "Image", &SlimSkApi::getImageFactory);
    installGetter(runtime, prototype, "Data", &SlimSkApi::getDataFactory);
    installGetter(runtime, prototype, "PathEffect",
                  &SlimSkApi::getPathEffectFactory);
    installGetter(runtime, prototype, "Path", &SlimSkApi::getPathFactory);
    installGetter(runtime, prototype, "PathBuilder",
                  &SlimSkApi::getPathBuilderFactory);
    installGetter(runtime, prototype, "MaskFilter",
                  &SlimSkApi::getMaskFilterFactory);
    installGetter(runtime, prototype, "RuntimeEffect",
                  &SlimSkApi::getRuntimeEffectFactory);
    installGetter(runtime, prototype, "Surface", &SlimSkApi::getSurfaceFactory);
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
