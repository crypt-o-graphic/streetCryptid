// Replaces src/features/map/render/offscreen.ts (as offscreen.web.ts does on web).
// Identical, except a 'ui' image is the raster snapshot itself: the app calls
// image.makeNonTextureImage(), a GPU->CPU readback that RN Skia implements with
// getDirectContext() and throws "No GPU context available." without one. A raster
// snapshot already IS a non-texture image, so nothing is lost.
import { Skia, type SkImage, type SkPicture } from '@shopify/react-native-skia';

export type ImageConsumer = 'same-thread' | 'ui';

export function renderPicture(
  picture: SkPicture,
  width: number,
  height: number,
  consumer: ImageConsumer
): SkImage | null {
  const g = globalThis as any;
  const t0 = g.__h.wallMs();
  try {
    const surface = Skia.Surface.MakeOffscreen(width, height);
    if (!surface) return null;
    try {
      surface.getCanvas().drawPicture(picture);
      surface.flush();
      return surface.makeImageSnapshot();
    } finally {
      surface.dispose();
    }
  } finally {
    picture.dispose();
    (g.__spikeRasters ??= []).push({ width, height, consumer, ms: g.__h.wallMs() - t0 });
  }
}
