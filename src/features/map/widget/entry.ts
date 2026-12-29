/**
 * The widget map renderer's bundle: what `scripts/build-widget-map.ts` compiles to Hermes
 * bytecode and the widget's native renderer loads (`modules/iroh-location/cpp/widget-map`).
 *
 * The runtime it lands in is a bare Hermes: no React Native, no `console`, no timers. The
 * native side provides `SkiaApi` (see `./skia`) and `__scWidgetHost.log`; `./globals`
 * supplies the rest, and this file publishes the one function the native side calls.
 */
import './globals';

import { renderWidgetMap, type WidgetMapPicture } from './render-widget-map';
import type { WidgetMapRequest } from './request';

/** Draw one map. `request` is `WidgetMap.request` as the core wrote it. */
(
  globalThis as unknown as {
    __scRenderWidgetMap: (request: string, tiles: ArrayBuffer[]) => WidgetMapPicture;
  }
).__scRenderWidgetMap = (request, tiles) =>
  renderWidgetMap(JSON.parse(request) as WidgetMapRequest, tiles);
