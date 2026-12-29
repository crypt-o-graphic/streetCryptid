# The widget map renderer for Android: the shared C++ (`../../../../cpp/widget-map`) behind
# one JNI call (`WidgetMapJni.cpp`, `widget/WidgetMapPicture.kt`).
#
# Hermes and JSI are the app's own shared libraries (prefab from hermes-android and
# react-android), so the APK carries no second JavaScript engine. Skia is the opposite: RN
# Skia's `librnskia.so` hides every Skia symbol, so nothing can link against it, and the
# renderer links the static Skia that RN Skia itself is built from. The linker keeps only the
# CPU raster the map uses.
cmake_minimum_required(VERSION 3.13)
project(scwidgetmap CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(SKIA_LIB "${SKIA_LIBS_PATH}/${ANDROID_ABI}/libskia.a")
if(NOT EXISTS "${SKIA_LIB}")
  message(FATAL_ERROR "scwidgetmap: no Skia at ${SKIA_LIB} (run `bun install`)")
endif()
add_library(sc_skia STATIC IMPORTED)
set_property(TARGET sc_skia PROPERTY IMPORTED_LOCATION "${SKIA_LIB}")
# Path operations live in this archive on Android, with the SVG the canvas wrapper names.
add_library(sc_skia_svg STATIC IMPORTED)
set_property(TARGET sc_skia_svg PROPERTY IMPORTED_LOCATION "${SKIA_LIBS_PATH}/${ANDROID_ABI}/libsvg.a")

find_package(ReactAndroid REQUIRED CONFIG)
find_package(hermes-engine REQUIRED CONFIG)

set(WIDGET_MAP_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../../../cpp/widget-map")

add_library(scwidgetmap SHARED
  WidgetMapJni.cpp
  "${WIDGET_MAP_DIR}/WidgetMapRenderer.cpp"
)

# The same definitions RN Skia compiles its wrappers with: they decide the layout of the
# classes shared with `libskia.a`.
target_compile_definitions(scwidgetmap PRIVATE
  SK_BUILD_FOR_ANDROID
  SK_GL
  SK_GANESH
  SK_DISABLE_LEGACY_SHAPER_FACTORY
  SK_IMAGE_READ_PIXELS_DISABLE_LEGACY_API
)
if(SC_HERMES_DEBUGGER)
  # A debug Hermes is built with its debugger, and its headers must be read the same way.
  target_compile_definitions(scwidgetmap PRIVATE HERMES_ENABLE_DEBUGGER=1)
endif()

# RN Skia's and Skia's headers are not written for -Wall in someone else's target.
target_compile_options(scwidgetmap PRIVATE -fexceptions -frtti -w -Os -ffunction-sections -fdata-sections)

target_include_directories(scwidgetmap PRIVATE
  "${WIDGET_MAP_DIR}"
  "${RN_SKIA_DIR}/cpp"
  "${RN_SKIA_DIR}/cpp/skia"
  "${RN_SKIA_DIR}/cpp/api"
  "${RN_SKIA_DIR}/cpp/api/third_party"
  "${RN_SKIA_DIR}/cpp/jsi"
  "${RN_SKIA_DIR}/cpp/rnskia"
  "${RN_SKIA_DIR}/cpp/utils"
)
# `ReactCommon/CallInvoker.h`, an interface with no code behind it: React Native's headers
# are read, and its library is not linked (a widget draws with no React Native loaded).
get_target_property(REACT_NATIVE_HEADERS ReactAndroid::reactnative INTERFACE_INCLUDE_DIRECTORIES)
target_include_directories(scwidgetmap SYSTEM PRIVATE ${REACT_NATIVE_HEADERS})

target_link_libraries(scwidgetmap
  ReactAndroid::jsi
  hermes-engine::hermesvm
  sc_skia_svg
  sc_skia
  jnigraphics
  android
  log
)
target_link_options(scwidgetmap PRIVATE
  -Wl,--gc-sections
  -Wl,--icf=all
  -Wl,--exclude-libs,ALL
  "-Wl,--version-script=${CMAKE_CURRENT_SOURCE_DIR}/exports.map"
)
set_property(TARGET scwidgetmap APPEND PROPERTY LINK_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/exports.map")

# 16 KB pages (Android 15 devices); NDK 27 and later do it by default.
if(CMAKE_ANDROID_NDK_VERSION VERSION_LESS "27")
  target_link_options(scwidgetmap PRIVATE "-Wl,-z,max-page-size=16384")
endif()
