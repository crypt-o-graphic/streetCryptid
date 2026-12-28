SPIKE sources for ../app-map.hbc (copied from the measurement scratchpad so the commit is
self-contained; paths inside build.ts still point at that scratchpad and need adjusting).
Build: `bun build.ts entry-widget`, then
`ios/Pods/hermes-engine/destroot/bin/hermesc -O -emit-binary -out ../app-map.hbc bundle-widget.js`.
The bundle aliases @shopify/react-native-skia to shims/rn-skia.ts (Skia = global SkiaApi) and
src/features/map/render/offscreen.ts to shims/offscreen.ts (CPU surface, no makeNonTextureImage).
../app-map-14-2624-5721.scg1 is one Seattle z14 tile decoded by the Rust core's mvt::decode_tile.
