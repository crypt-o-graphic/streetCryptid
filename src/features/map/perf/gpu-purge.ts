import { Skia } from '@shopify/react-native-skia';

/** Free what nothing holds in Skia's GPU cache (our patch to React Native Skia; iOS only). */
export function purgeGpuResources(): void {
  (Skia as { purgeGpuResources?: () => void }).purgeGpuResources?.();
}
