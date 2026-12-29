// Draws one widget map to a PNG on a Mac, through the renderer the widgets run.
//
//   widget-shot-host <widget-map.hbc> <out.png> <request.json> [tile.scg1 ...]
//
// This is a third caller of `modules/iroh-location/cpp/widget-map`, beside the iOS bridge
// and the Android one: the same C++, the same bytecode bundle, the same CPU Skia. It draws
// nothing itself. `scripts/widget-shot.sh` builds and runs it.
#include "WidgetMapRenderer.h"

#include <cstdio>
#include <fstream>
#include <iterator>

#include "include/core/SkImageInfo.h"
#include "include/core/SkPixmap.h"
#include "include/core/SkStream.h"
#include "include/encode/SkPngEncoder.h"

static std::shared_ptr<std::vector<uint8_t>> slurp(const char *path) {
  std::ifstream file(path, std::ios::binary);
  if (!file) {
    fprintf(stderr, "widget-shot: cannot read %s\n", path);
    exit(2);
  }
  return std::make_shared<std::vector<uint8_t>>(std::istreambuf_iterator<char>(file),
                                                std::istreambuf_iterator<char>());
}

int main(int argc, char **argv) {
  using namespace sc::widgetmap;
  if (argc < 4) {
    fprintf(stderr, "usage: %s <widget-map.hbc> <out.png> <request.json> [tile.scg1 ...]\n",
            argv[0]);
    return 2;
  }
  auto json = slurp(argv[3]);
  std::string request(json->begin(), json->end());
  std::vector<TileBytes> tiles;
  for (int i = 4; i < argc; i++) {
    auto bytes = slurp(argv[i]);
    tiles.push_back({bytes->data(), bytes->size(), bytes});
  }

  std::vector<uint8_t> pixels;
  int width = 0, height = 0;
  std::string error;
  try {
    Renderer renderer(argv[1], [](const std::string &line) {
      fprintf(stderr, "widget-shot: %s\n", line.c_str());
    });
    bool drawn = renderer.render(
        request, tiles,
        [&](int w, int h) {
          width = w;
          height = h;
          pixels.assign(static_cast<size_t>(w) * h * 4, 0);
          return pixels.data();
        },
        error);
    if (!drawn) {
      fprintf(stderr, "widget-shot: %s\n", error.c_str());
      return 1;
    }
  } catch (const std::exception &e) {
    fprintf(stderr, "widget-shot: %s\n", e.what());
    return 1;
  }

  SkPixmap pixmap(SkImageInfo::Make(width, height, kRGBA_8888_SkColorType, kPremul_SkAlphaType),
                  pixels.data(), static_cast<size_t>(width) * 4);
  SkFILEWStream out(argv[2]);
  if (!out.isValid() || !SkPngEncoder::Encode(&out, pixmap, {})) {
    fprintf(stderr, "widget-shot: cannot write %s\n", argv[2]);
    return 1;
  }
  return 0;
}
