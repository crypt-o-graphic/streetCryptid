/**
 * Nothing to purge in a browser, and nothing imported: `release-gpu-memory` is loaded by the
 * root layout, before CanvasKit, and React Native Skia's web API binds to whatever CanvasKit
 * is when it is first imported. Importing it here left every later Skia call in the web build
 * holding `undefined` (the first-launch splash threw, and the page stayed blank).
 */
export function purgeGpuResources(): void {}
