/**
 * Headless map screenshotter — draws the app's map to a PNG on the host, with no
 * simulator.
 *
 * The region is drawn by the renderer the app and the widgets use (`sc-map-render`,
 * through its host tool `map-render-shot`), from the same inputs the app packs for
 * it (`computeRegionSpec`, the app's tile sources, `render/region-job.ts`). CanvasKit
 * only places that bitmap for the camera and draws the text overlays, so a rendering
 * change can be eyeballed at several zooms and places before/after without a build.
 *
 * Needs EXPO_PUBLIC_TILE_URL (see .env.local); tiles are fetched straight from
 * the tileset — the privacy bundle path is a client concern, not a render one.
 *
 *   bun scripts/map-shot.ts --out /tmp/shots --places westcoast,europe --zooms 4,8,12
 *   bun scripts/map-shot.ts --scheme tokyo --mode dark --places westcoast --zooms 13
 *   bun scripts/map-shot.ts --out /tmp/shots --highways   # keep motorways on
 *   bun scripts/map-shot.ts --places seatac --no-structures  # buildings/aeroway off
 *   bun scripts/map-shot.ts --places seattle --zooms 12,10,8 --exploration
 *   bun scripts/map-shot.ts --places seattle --zooms 17 --labels
 *   bun scripts/map-shot.ts --places pacific --zooms 3 --cryptids
 *   bun scripts/map-shot.ts --places seattle --zooms 17 --labels --transit
 *   bun scripts/map-shot.ts --places kyoto --zooms 9.5,12 --labels --terrain-url https://…/terrain
 *   bun scripts/map-shot.ts --places seattle --zooms 15 --dump   # keep the renderer's inputs
 *
 * `--exploration` seeds the deterministic demo walk at the place and renders the
 * real exploration layer from the app's own `buildCellField`, so the resolution ladder
 * (`core/cell-ladder.ts`) can be eyeballed rung by rung.
 *
 * `--terrain-url` shades parkland from a `/terrain` endpoint through the app's
 * own elevation source (the map server, or its fixture-server with `-terrain`);
 * without it the shot shows the canopy fallback, as a phone does before the
 * terrain bake is live.
 *
 * `SC_SHOT_PR=1` renders at one device px per logical px — what a phone's region
 * bitmap actually gets (`MAX_IMAGE_DIM`) — and `SC_SHOT_TILE_ZOOM=13` forces the
 * data zoom, e.g. to see what a z13 preview stage draws at street zoom.
 *
 * `--labels` and `--cryptids` draw the two React overlays the shotter otherwise
 * cannot show: the name chips `selectMapLabels` places (street, park, POI, house
 * number) and the sea cryptids `visibleOceanCryptids` places. Both call the same
 * pure selectors the app calls and reuse the app's own metrics, so what comes
 * out is the real placement — the only difference is CanvasKit drawing the glyphs
 * instead of react-native <Text>.
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { scaleFor, visibleWorldRect } from '../src/features/map/core/camera';
import { latLonToWorld } from '../src/features/map/core/mercator';
import { computeRegionSpec, type RegionSpec } from '../src/features/map/core/region';
import { type RoadLayerOptions } from '../src/features/map/core/road-lod';
import type { CameraState, MapPalette, Viewport } from '../src/features/map/core/types';
import { buildCellField } from '../src/features/map/core/cell-field';
import {
  createExplorationIndex,
  demoExploration,
} from '../src/features/map/core/exploration-index';
import { createExplorationRollup } from '../src/features/map/core/exploration-rollup';
import { createH3Grid, realH3 } from '../src/features/map/core/h3-grid';
import {
  chipWidthPx,
  PEAK_MARKER_PX,
  selectMapLabels,
  LABEL_FONT_SIZE,
  LABEL_HEIGHT_PX,
  LABEL_LETTER_SPACING,
  type MapLabel,
} from '../src/features/map/core/map-labels';
import {
  CRYPTID_FONT_SIZE,
  CRYPTID_LINE_HEIGHT,
  cryptidMetrics,
  oceanCryptidOpacity,
  oceanCryptidScale,
  visibleOceanCryptids,
} from '../src/features/map/core/ocean-cryptids';
import { regionImageLayout } from '../src/features/map/render/shader-uniforms';
import { mergePacked, type PackedGeometry } from '../src/features/map/tiles/packed-geometry';
import { BundleFetchByteSource } from '../src/features/map/tiles/bundle-fetch';
import { MemoryBundleResumeStore } from '../src/features/map/tiles/bundle-resume-store';
import { DecodingGeometrySource } from '../src/features/map/tiles/decode-source';
import type { GeometrySource } from '../src/features/map/tiles/geometry-source';
import { MartinByteSource } from '../src/features/map/tiles/martin-source';
import {
  TerrariumElevationSource,
  type ElevationSource,
  type ImageDecoder,
} from '../src/features/map/tiles/elevation-source';
import { createTileByteStore, InMemoryTileDb } from '../src/features/map/tiles/sqlite-tile-store';
import { StreamingBundleSource } from '../src/features/map/tiles/streaming-bundle-source';
import { CachedGeometrySource } from '../src/features/map/tiles/tile-cache';
import {
  MartinTileBundleSource,
  TILE_BUNDLE_ANCHOR_ZOOM,
} from '../src/features/map/tiles/tile-bundle';
import { tilesCovering, type DataZoomRange } from '../src/features/map/tiles/tile-math';
import { CryptidThemes } from '../src/constants/cryptid-theme';
import { rebaseGeometry, writeDump, type DumpInput } from './map-parity/dump';
import { BUILT_IN_MAP_COLOR_SCHEMES } from '../src/features/map/theme/map-color-schemes';

/** The planet bake's data zooms (mirrors `features/map/config.ts`, which pulls in RN). */
const PLANET_DATA_ZOOMS: DataZoomRange = { min: 0, max: 14 };

interface Place {
  readonly id: string;
  readonly label: string;
  readonly lat: number;
  readonly lon: number;
}

/**
 * The four river-heavy regions this harness is pointed at by default. Each is a
 * city standing on a major river, so one center works at street zoom (the city
 * grid for scale next to the river) and at continental zoom (its whole basin).
 */
const PLACES: readonly Place[] = [
  { id: 'westcoast', label: 'US west coast — Sacramento', lat: 38.58, lon: -121.49 },
  { id: 'africa', label: 'Central Africa — Kinshasa / Congo', lat: -4.3, lon: 15.31 },
  { id: 'india', label: 'Northern India — Varanasi / Ganges', lat: 25.32, lon: 83.01 },
  { id: 'europe', label: 'Europe — Cologne / Rhine', lat: 50.94, lon: 6.96 },
  // Not a river city: the case the building/aeroway layer exists for. A big
  // terminal, a huge apron, and runways that are otherwise blank ground.
  { id: 'seatac', label: 'SeaTac airport — Seattle', lat: 47.4435, lon: -122.3016 },
  // Home, and the densest built ground in the fixture set: downtown towers on
  // one side of I-5, Capitol Hill's blocks on the other.
  { id: 'seattle', label: 'Seattle — downtown / Capitol Hill', lat: 47.6097, lon: -122.3331 },
  // Small detached houses on a grid: the building outline worst case.
  { id: 'queenanne', label: 'Seattle — Queen Anne houses', lat: 47.6325, lon: -122.357 },
  // The same houses across a z14 tile's north edge: a flat line through a row of
  // roofs here means a tile's clip buffer is being outlined.
  { id: 'tileseam', label: 'Seattle — houses on a tile edge', lat: 47.63578, lon: -122.357 },
  // Forested hills around a basin, a lake and the sea within one range view:
  // what the terrain parkland, ground cover and peak labels are tuned on.
  { id: 'kyoto', label: 'Kyoto — basin, Higashiyama, Lake Biwa', lat: 35.0116, lon: 135.7681 },
  // Rainforest, glaciers and peaks in a national park ringed by a national forest:
  // where greenery and ground cover cut over between data zooms.
  { id: 'olympics', label: 'Olympic Peninsula — Forks / Mount Olympus', lat: 47.85, lon: -123.75 },
  { id: 'rainier', label: 'Mount Rainier', lat: 46.8523, lon: -121.7603 },
  { id: 'olympic-coast', label: 'Northwest Olympic Peninsula', lat: 48.1, lon: -124.58 },
  // Commercial forest behind Hood Canal: raster-derived landcover edges and logging roads.
  { id: 'quilcene', label: 'Quilcene — forest roads', lat: 47.82, lon: -122.88 },
  // Open water at globe zoom: what `--cryptids` exists to show, and the one view
  // where the exploration ladder has deliberately gone dark.
  { id: 'pacific', label: 'North Pacific — open water', lat: 25, lon: -150 },
  // The densest built ground there is: what a region costs to draw at its worst.
  { id: 'tokyo', label: 'Tokyo — Nihonbashi / Sumida', lat: 35.6895, lon: 139.7835 },
  // Suburbs, a river valley, parkland and the sea in one range view.
  { id: 'oceanside', label: 'Oceanside — Guajome / San Luis Rey', lat: 33.2403, lon: -117.2653 },
];

/**
 * z4 is as far out as rivers exist at all (OpenMapTiles starts the `waterway`
 * layer at z3 tiles, and the region fetches one zoom coarser); z13 is street
 * zoom. Everything between is where the report said it looked worst.
 */
const DEFAULT_ZOOMS = [4, 7, 10, 13];
/** `SC_SHOT_VIEWPORT=440x956` draws for another screen (a phone's, to time what it renders). */
const [VIEW_W, VIEW_H] = (process.env.SC_SHOT_VIEWPORT ?? '390x780').split('x').map(Number);
const VIEWPORT: Viewport = { width: VIEW_W, height: VIEW_H };
const PIXEL_RATIO = Number(process.env.SC_SHOT_PR ?? 2);

/** Line break inside a cryptid's ASCII art. */
const NEWLINE = '\n';

/**
 * Halo blur sigma, and how many times to lay it down. RN's `textShadowRadius` is
 * a solid glow; one blurred Skia pass is far fainter, so it is repeated to reach
 * a comparable weight.
 */
const HALO_SIGMA = 2.2;
const HALO_PASSES = 4;

const args = parseArgs(process.argv.slice(2));
const tileUrl = process.env.EXPO_PUBLIC_TILE_URL;
if (!tileUrl) {
  console.error('EXPO_PUBLIC_TILE_URL is unset — `set -a && . ./.env.local` first.');
  process.exit(2);
}

const require_ = createRequire(import.meta.url);
const CanvasKitInit = require_('canvaskit-wasm');
const canvasKitDir = dirname(require_.resolve('canvaskit-wasm'));

const REPO = fileURLToPath(new URL('..', import.meta.url));
/** The Rust renderer's host tool, built by `buildRenderer`. */
const RENDERER = join(REPO, 'target/release/map-render-shot');

function buildRenderer(): void {
  const build = spawnSync(
    'cargo',
    [
      'build',
      '-q',
      '--release',
      '-p',
      'sc-map-render',
      '--features',
      'cli',
      '--bin',
      'map-render-shot',
    ],
    { cwd: REPO, stdio: 'inherit' }
  );
  if (build.status !== 0) throw new Error('building map-render-shot failed');
}

async function main(): Promise<void> {
  const CanvasKit = await CanvasKitInit({
    locateFile: (file: string) => join(canvasKitDir, file),
  });
  const outDir = resolve(args.out ?? '/tmp/map-shots');
  await mkdir(outDir, { recursive: true });
  const jobDir = await mkdtemp(join(tmpdir(), 'map-shot-'));
  buildRenderer();

  const places = args.places ? PLACES.filter((p) => args.places!.includes(p.id)) : PLACES;
  const zooms = args.zooms ?? DEFAULT_ZOOMS;
  const layers: RoadLayerOptions = { highways: args.highways ?? false };
  const selectedScheme = args.scheme
    ? BUILT_IN_MAP_COLOR_SCHEMES.find((scheme) => scheme.id === args.scheme)
    : null;
  if (args.scheme && !selectedScheme) {
    throw new Error(`unknown scheme ${args.scheme}`);
  }
  const palette = selectedScheme
    ? selectedScheme[args.mode ?? 'light']
    : CryptidThemes.daybreak.canvas;
  const source = createSource(tileUrl!);
  // Terrain through the app's own elevation source (privacy bundles, in-memory
  // store), decoded by CanvasKit instead of device Skia.
  const elevationSource = args.terrainUrl
    ? createElevationSource(args.terrainUrl, canvasKitImageDecoder(CanvasKit))
    : null;

  // One grid + one rollup for the whole run, exactly as `MapEngine` holds them,
  // so the coarse-rung ancestor sets are built once and reused across zooms.
  const grid = createH3Grid(realH3());
  const rollup = args.exploration ? createExplorationRollup(grid) : null;

  // The overlays are type, so they need a real face. IBM Plex Mono 500 is the
  // one `render/map-labels.tsx` and `render/ocean-cryptid-layer.tsx` both name.
  const typeface =
    args.labels || args.cryptids
      ? CanvasKit.Typeface.MakeFreeTypeFaceFromData(
          (
            await readFile(
              'node_modules/@expo-google-fonts/ibm-plex-mono/500Medium/IBMPlexMono_500Medium.ttf'
            )
          ).buffer
        )
      : null;
  if ((args.labels || args.cryptids) && !typeface) throw new Error('failed to load IBM Plex Mono');
  // The cryptid layer uses the heavier face the app loads for it.
  const boldTypeface = args.cryptids
    ? CanvasKit.Typeface.MakeFreeTypeFaceFromData(
        (
          await readFile(
            'node_modules/@expo-google-fonts/ibm-plex-mono/600SemiBold/IBMPlexMono_600SemiBold.ttf'
          )
        ).buffer
      )
    : null;

  for (const place of places) {
    const home = latLonToWorld({ lat: place.lat, lon: place.lon });
    // The same deterministic walk the fixture dataset uses, so the shot shows a
    // plausible territory rather than a blank or a contrived blob.
    const exploration = args.exploration
      ? createExplorationIndex(demoExploration(grid, home))
      : null;

    for (const zoom of zooms) {
      const camera: CameraState = { center: home, zoom };
      const baseSpec = computeRegionSpec(camera, VIEWPORT, { dataZooms: PLANET_DATA_ZOOMS });
      const spec = process.env.SC_SHOT_TILE_ZOOM
        ? { ...baseSpec, tileZoom: Number(process.env.SC_SHOT_TILE_ZOOM) }
        : baseSpec;
      // Rebased, so the renderer gets the tiles a phone has.
      const geometry = rebaseGeometry(await loadGeometry(source, spec));
      // The ladder decides the resolution; `spec.cellRes` is null once the
      // camera drops below its coarsest rung, which is exactly when the layer
      // should vanish from the shot too.
      const cellField =
        args.exploration && spec.cellRes !== null
          ? buildCellField(grid, spec.rect, spec.cellRes, exploration!, rollup!)
          : null;
      const elevation = elevationSource ? await elevationSource.elevationFor(spec) : null;
      const suffix = selectedScheme ? `-${selectedScheme.id}-${args.mode ?? 'light'}` : '';
      const name = `${place.id}-z${zoom}${suffix}`;
      const file = join(outDir, `${name}.png`);
      // `--dump` keeps the region bitmap and what it was drawn from beside the shot.
      const regionPng = await drawRegion(join(args.dump ? outDir : jobDir, name), {
        spec,
        palette,
        geometry,
        elevation,
        cellField,
        highways: layers.highways ?? false,
        transit: args.transit ?? false,
        structures: !args.noStructures,
      });
      const png = composeShot({
        CanvasKit,
        regionPng,
        spec,
        camera,
        palette,
        typeface,
        boldTypeface,
        // The real selectors, called exactly as the app calls them.
        // Mirrors `map-view.tsx`: a stop name hides with the lines it belongs to.
        labels: args.labels
          ? selectMapLabels(
              geometry,
              {
                zoom: camera.zoom,
                rect: visibleWorldRect(camera, VIEWPORT),
              },
              { highwaysEnabled: layers.highways, transitEnabled: args.transit }
            )
          : null,
        cryptids: args.cryptids ? visibleOceanCryptids(camera, VIEWPORT) : null,
        chrome: CryptidThemes.daybreak.chrome,
      });
      await writeFile(file, png);
      console.log(
        `${file}  ${place.label} z${zoom}  mask ${spec.maskWidth}x${spec.maskHeight}` +
          (args.exploration
            ? `  cellRes ${spec.cellRes ?? 'hidden'} (${cellField?.cells.length ?? 0} cells)`
            : '')
      );
    }
  }
  await rm(jobDir, { recursive: true, force: true });
}

// ─── geometry ────────────────────────────────────────────────────────────────

/**
 * The app's own source chain, minus the native decoder. It matters that this is
 * the real thing: the tileset only serves z0–10 as plain XYZ, and everything
 * from z11 up arrives through the privacy bundle endpoint, so a naive
 * `{url}/{z}/{x}/{y}` fetch renders street zooms as empty ground.
 */
function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return Promise.resolve(new Uint8Array(createHash('sha256').update(bytes).digest()));
}

function createSource(url: string): GeometrySource {
  return new CachedGeometrySource(
    new DecodingGeometrySource(
      new BundleFetchByteSource({
        coarseUpstream: new MartinByteSource(url),
        // The stream phones use (`/bundle/v4`, then v3), never `/bundle/v1`: a shot drawn
        // from another route exercises a path nothing ships, and the server sheds it first.
        bundleUpstream: new StreamingBundleSource(
          url,
          async () => new MemoryBundleResumeStore(),
          sha256
        ),
        store: createTileByteStore({ openDb: async () => new InMemoryTileDb() }),
        sourceId: 'planet-z10-shot',
        anchorZoom: TILE_BUNDLE_ANCHOR_ZOOM,
        ttlMs: 30 * 24 * 60 * 60 * 1000,
      })
    ),
    256
  );
}

function createElevationSource(url: string, decode: ImageDecoder): ElevationSource {
  return new TerrariumElevationSource(
    new BundleFetchByteSource({
      coarseUpstream: new MartinByteSource(url),
      bundleUpstream: new MartinTileBundleSource(url),
      store: createTileByteStore({ openDb: async () => new InMemoryTileDb() }),
      sourceId: 'terrain-v1',
      anchorZoom: TILE_BUNDLE_ANCHOR_ZOOM,
      ttlMs: 30 * 24 * 60 * 60 * 1000,
    }),
    decode
  );
}

/** CanvasKit twin of `tiles/skia-image-decoder.ts`. */
function canvasKitImageDecoder(CanvasKit: any): ImageDecoder {
  return (bytes) => {
    const image = CanvasKit.MakeImageFromEncoded(bytes);
    if (!image) return null;
    const width = image.width();
    const height = image.height();
    const rgba = image.readPixels(0, 0, {
      width,
      height,
      colorType: CanvasKit.ColorType.RGBA_8888,
      alphaType: CanvasKit.AlphaType.Unpremul,
      colorSpace: CanvasKit.ColorSpace.SRGB,
    });
    image.delete();
    return rgba instanceof Uint8Array ? { width, height, rgba } : null;
  };
}

async function loadGeometry(source: GeometrySource, spec: RegionSpec): Promise<PackedGeometry> {
  const tiles = tilesCovering(spec.rect, spec.tileZoom);
  const parts = await Promise.all(tiles.map((tile) => source.getTile(tile)));
  return mergePacked(parts);
}

// ─── render ──────────────────────────────────────────────────────────────────

interface ShotInput {
  CanvasKit: any;
  /** The region bitmap the Rust renderer drew, as PNG bytes. */
  regionPng: Uint8Array;
  spec: RegionSpec;
  camera: CameraState;
  palette: MapPalette;
  typeface: any;
  boldTypeface: any;
  /** Name chips to draw over the field (--labels), or null. */
  labels: readonly MapLabel[] | null;
  /** Sea cryptids to draw (--cryptids), or null. */
  cryptids: ReturnType<typeof visibleOceanCryptids> | null;
  chrome: { readonly island: string; readonly ink: string };
}

/**
 * Draw the region with the renderer the app and the widgets use: write what it is drawn from
 * (`map-parity/dump.ts`) and hand that to `map-render-shot`.
 */
async function drawRegion(base: string, input: DumpInput): Promise<Uint8Array> {
  await writeDump(base, input);
  const out = `${base}.region.png`;
  const run = spawnSync(RENDERER, [`${base}.json`, '--out', out, '--threads', '4'], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  if (run.status !== 0) throw new Error(`map-render-shot failed on ${base}.json`);
  return new Uint8Array(await readFile(out));
}

/** The region bitmap as the app shows it: placed for the camera, with the overlays on top. */
function composeShot({
  CanvasKit,
  regionPng,
  spec,
  camera,
  palette,
  typeface,
  boldTypeface,
  labels,
  cryptids,
  chrome,
}: ShotInput): Uint8Array {
  const regionImage = CanvasKit.MakeImageFromEncoded(regionPng);
  if (!regionImage) throw new Error('the region bitmap did not decode');
  const scale = scaleFor(spec.zoom);
  const layout = regionImageLayout(spec);

  // Photograph the same padded bitmap and pixel grid the app displays, not a
  // viewport-only draw that hides region-replacement sampling errors.
  const view = visibleWorldRect(camera, VIEWPORT);
  const offX = (view.minX - spec.rect.minX) * scale;
  const offY = (view.minY - spec.rect.minY) * scale;

  const surface = CanvasKit.MakeSurface(
    VIEWPORT.width * PIXEL_RATIO,
    VIEWPORT.height * PIXEL_RATIO
  );
  if (!surface) throw new Error('CanvasKit.MakeSurface failed');
  const canvas = surface.getCanvas();
  canvas.save();
  canvas.scale(PIXEL_RATIO, PIXEL_RATIO);
  canvas.translate(
    -(view.minX - layout.rect.minX) * scale,
    -(view.minY - layout.rect.minY) * scale
  );
  canvas.scale(1 / layout.pixelRatio, 1 / layout.pixelRatio);
  canvas.drawImageOptions(
    regionImage,
    0,
    0,
    CanvasKit.FilterMode.Linear,
    CanvasKit.MipmapMode.None
  );
  canvas.restore();

  // The React overlays sit in SCREEN space, not region space — so they are drawn
  // after the region translate is popped, positioned the way the layers position
  // them (anchor-space point minus the region offset).
  if (labels && typeface) {
    drawLabels(CanvasKit, canvas, labels, spec, palette, chrome, typeface, offX, offY);
  }
  if (cryptids && boldTypeface) {
    drawCryptids(CanvasKit, canvas, cryptids, spec, camera, palette, boldTypeface, offX, offY);
  }

  const snapshot = surface.makeImageSnapshot();
  const png = snapshot.encodeToBytes();
  snapshot.delete();
  surface.delete();
  regionImage.delete();
  return png as Uint8Array;
}

/**
 * Name chips over the dot field — the CanvasKit twin of `render/map-labels.tsx`.
 *
 * The placement is not re-derived: `selectMapLabels` already chose and collided
 * these, and the chip geometry here reuses `labelWidthPx` and `LABEL_HEIGHT_PX`,
 * the very constants the RN styles are built from. So a chip that overlaps here
 * would overlap on the phone.
 */
function drawLabels(
  CanvasKit: any,
  canvas: any,
  labels: readonly MapLabel[],
  spec: RegionSpec,
  palette: MapPalette,
  chrome: { readonly island: string; readonly ink: string },
  typeface: any,
  offX: number,
  offY: number
): void {
  const scale = scaleFor(spec.zoom);
  const font = new CanvasKit.Font(typeface, LABEL_FONT_SIZE);
  const chipPaint = new CanvasKit.Paint();
  chipPaint.setAntiAlias(true);
  // The island surface is a translucent rgba() in the theme; approximate it with
  // the near-white it resolves to over the daybreak canvas.
  chipPaint.setColor(CanvasKit.Color(255, 255, 255, 0.9));

  canvas.save();
  canvas.scale(PIXEL_RATIO, PIXEL_RATIO);
  for (const label of labels) {
    const width = chipWidthPx(label.kind, label.text);
    const cx = (label.world[0] - spec.rect.minX) * scale - offX;
    const cy = (label.world[1] - spec.rect.minY) * scale - offY;
    if (cx < -width || cy < -LABEL_HEIGHT_PX || cx > VIEWPORT.width + width) continue;

    const rgb =
      label.kind === 'area' || label.kind === 'peak'
        ? palette.parkLabel
        : label.kind === 'poi' || label.kind === 'housenumber'
          ? palette.building
          : palette.streetLabel;
    const alpha = label.kind === 'housenumber' ? 0.62 : 1;

    canvas.save();
    canvas.translate(cx, cy);
    canvas.rotate((label.angle * 180) / Math.PI, 0, 0);
    chipPaint.setAlphaf(0.9 * alpha);
    canvas.drawRRect(
      CanvasKit.RRectXY(
        CanvasKit.XYWHRect(-width / 2, -LABEL_HEIGHT_PX / 2, width, LABEL_HEIGHT_PX),
        3,
        3
      ),
      chipPaint
    );

    // Mono + letter spacing: place each glyph on the same advance the RN text
    // layout uses (LABEL_CHAR_PX), rather than letting Skia shape it.
    const textPaint = new CanvasKit.Paint();
    textPaint.setColor(CanvasKit.Color(rgb[0], rgb[1], rgb[2], alpha));
    textPaint.setAntiAlias(true);
    const advance = LABEL_FONT_SIZE * 0.6 + LABEL_LETTER_SPACING;
    // The peak chip leads with a drawn summit mark (render/map-labels.tsx).
    const marker = label.kind === 'peak' ? PEAK_MARKER_PX : 0;
    let x = -((label.text.length * advance + marker) / 2) + marker;
    if (marker) {
      const mark = CanvasKit.Path.MakeFromSVGString(
        `M${x - marker + 3.5} -3L${x - marker + 7} 3L${x - marker} 3Z`
      );
      if (mark) {
        canvas.drawPath(mark, textPaint);
        mark.delete();
      }
    }
    for (const ch of label.text) {
      canvas.drawText(ch, x, LABEL_FONT_SIZE * 0.36, textPaint, font);
      x += advance;
    }
    textPaint.delete();
    canvas.restore();
  }
  chipPaint.delete();
  font.delete();
  canvas.restore();
}

/**
 * Sea cryptids — the CanvasKit twin of `render/ocean-cryptid-layer.tsx`, at the
 * layer's own fade and ink. Drawn at their resting position: the drift is a
 * UI-thread animation and a still frame is one moment of it.
 */
function drawCryptids(
  CanvasKit: any,
  canvas: any,
  cryptids: ReturnType<typeof visibleOceanCryptids>,
  spec: RegionSpec,
  camera: CameraState,
  palette: MapPalette,
  boldTypeface: any,
  offX: number,
  offY: number
): void {
  const scale = scaleFor(spec.zoom);
  const opacity = oceanCryptidOpacity(camera.zoom);
  if (opacity <= 0) return;
  const [r, g, b] = palette.streetLabel;

  const font = new CanvasKit.Font(boldTypeface, CRYPTID_FONT_SIZE);
  const paint = new CanvasKit.Paint();
  paint.setColor(CanvasKit.Color(r, g, b, opacity));
  paint.setAntiAlias(true);
  const wavePaint = new CanvasKit.Paint();
  wavePaint.setColor(CanvasKit.Color(r, g, b, opacity * 0.7));
  wavePaint.setAntiAlias(true);
  // The layer's `textShadow` halo, as a blurred pass underneath. Same job: clear
  // a little background so thin ASCII does not dissolve into the dot field.
  const [hr, hg, hb] = palette.bg;
  const haloPaint = new CanvasKit.Paint();
  haloPaint.setColor(CanvasKit.Color(hr, hg, hb, opacity));
  haloPaint.setAntiAlias(true);
  haloPaint.setMaskFilter(
    CanvasKit.MaskFilter.MakeBlur(CanvasKit.BlurStyle.Normal, HALO_SIGMA, false)
  );

  canvas.save();
  canvas.scale(PIXEL_RATIO, PIXEL_RATIO);
  for (const cryptid of cryptids) {
    const x = (cryptid.world[0] - spec.rect.minX) * scale - offX;
    const y = (cryptid.world[1] - spec.rect.minY) * scale - offY;
    const lines = [...cryptid.art.split(NEWLINE), cryptid.waves];
    const size = oceanCryptidScale(camera.zoom);
    const { width, height } = cryptidMetrics(cryptid.art, cryptid.waves);
    canvas.save();
    canvas.translate(x, y);
    canvas.scale(size, size);
    canvas.translate(-width / 2, -height / 2);
    // Halo first for every row, so one glyph's glow never washes out its neighbour.
    lines.forEach((line, i) => {
      const baseline = i * CRYPTID_LINE_HEIGHT + 12;
      for (let pass = 0; pass < HALO_PASSES; pass++) {
        canvas.drawText(line, 0, baseline, haloPaint, font);
      }
    });
    lines.forEach((line, i) => {
      const isWaves = i === lines.length - 1;
      canvas.drawText(line, 0, i * CRYPTID_LINE_HEIGHT + 12, isWaves ? wavePaint : paint, font);
    });
    canvas.restore();
  }
  haloPaint.delete();
  wavePaint.delete();
  paint.delete();
  font.delete();
  canvas.restore();
}

// ─── args ────────────────────────────────────────────────────────────────────

interface Args {
  out?: string;
  places?: string[];
  zooms?: number[];
  exploration?: boolean;
  labels?: boolean;
  cryptids?: boolean;
  transit?: boolean;
  highways?: boolean;
  noStructures?: boolean;
  /** Keep each region bitmap and what it was drawn from beside the shot. */
  dump?: boolean;
  /** A `/terrain` base url (e.g. a local fixture-server -terrain) to shade parkland from. */
  terrainUrl?: string;
  scheme?: string;
  mode?: 'light' | 'dark';
}

function parseArgs(argv: readonly string[]): Args {
  const out: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') out.out = argv[++i];
    else if (arg === '--places') out.places = argv[++i].split(',');
    else if (arg === '--exploration') out.exploration = true;
    else if (arg === '--labels') out.labels = true;
    else if (arg === '--cryptids') out.cryptids = true;
    else if (arg === '--transit') out.transit = true;
    else if (arg === '--zooms') out.zooms = argv[++i].split(',').map(Number);
    else if (arg === '--scheme') out.scheme = argv[++i];
    else if (arg === '--mode') {
      const mode = argv[++i];
      if (mode !== 'light' && mode !== 'dark') throw new Error('--mode expects light or dark');
      out.mode = mode;
    } else if (arg === '--highways') out.highways = true;
    else if (arg === '--no-structures') out.noStructures = true;
    else if (arg === '--dump') out.dump = true;
    else if (arg === '--terrain-url') out.terrainUrl = argv[++i];
    else throw new Error(`unknown flag ${arg}`);
  }
  return out;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(tileUrl ? message.replaceAll(tileUrl, '<tile-url>') : message);
  process.exitCode = 1;
});
