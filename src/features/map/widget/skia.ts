/**
 * `@shopify/react-native-skia`, for the widget's map renderer.
 *
 * The renderer runs the app's map raster on a bare Hermes runtime with no React Native in
 * it (`modules/iroh-location/cpp/widget-map`). The native side installs RN Skia's own JSI
 * object as `globalThis.SkiaApi`, which is exactly what RN Skia's `Skia` export is on a
 * phone, and the bundler (`scripts/build-widget-map.ts`) resolves the package to this
 * file. The enums are RN Skia's own, from its sources, so their values cannot drift.
 */
import type { Skia as SkiaApi } from '@shopify/react-native-skia/src/skia/types';

export const Skia = (globalThis as unknown as { SkiaApi: SkiaApi }).SkiaApi;

export { ClipOp } from '@shopify/react-native-skia/src/skia/types/Canvas';
export { BlurStyle } from '@shopify/react-native-skia/src/skia/types/MaskFilter';
export { BlendMode } from '@shopify/react-native-skia/src/skia/types/Paint/BlendMode';
export {
  PaintStyle,
  StrokeCap,
  StrokeJoin,
} from '@shopify/react-native-skia/src/skia/types/Paint/Paint';
export { FillType } from '@shopify/react-native-skia/src/skia/types/Path/Path';
export { ColorType } from '@shopify/react-native-skia/src/skia/types/Image/ColorType';
export { FilterMode, MipmapMode } from '@shopify/react-native-skia/src/skia/types/Image/Image';
export { AlphaType } from '@shopify/react-native-skia/src/skia/types/Image/ImageFactory';
export { TileMode } from '@shopify/react-native-skia/src/skia/types/ImageFilter/ImageFilter';
