#!/usr/bin/env bun
/**
 * How long a place takes to appear, measured on the app's real tile pipeline.
 *
 *   set -a && . ./.env.local && set +a
 *   bun scripts/map-load-bench.ts                          # tokyo on lte
 *   bun scripts/map-load-bench.ts --places tokyo,tokyo-edge,kyoto --links lte,poor,wifi
 *   bun scripts/map-load-bench.ts --planet http://127.0.0.1:8089/planet   # a replay server
 *   bun scripts/map-load-bench.ts --serve lte --port 8090                 # the throttle alone
 *   bun scripts/map-load-bench.ts --json out.json          # for --compare
 *   bun scripts/map-load-bench.ts --compare before.json
 *   bun scripts/map-load-bench.ts --places kyoto --after tokyo-wide:4     # a pan mid-download
 *   bun scripts/map-load-bench.ts --places kyoto --after tokyo-wide:4 --no-want   # as it was
 *   bun scripts/map-load-bench.ts --revisit                # then the same view again: the cache
 *
 * It builds the engine the app builds (`MapEngine` over the cached, decoding, bundle-fetching
 * source chain, with the streaming bundle source and the terrain source beside it) and points
 * it at the production tile server THROUGH A THROTTLE: a child process that proxies the
 * server at a fixed link rate with added latency, optionally dropping connections. Then it
 * asks for one cold view and records when each picture of it was published and what that
 * picture covered.
 *
 * Why a throttle: from a desk the server sends Tokyo's 41 MB bundle in under two seconds,
 * and every problem a phone has with it is invisible. On LTE the same bundle is half a
 * minute, and the question that matters is what is on screen while it arrives.
 *
 * What it is NOT: a phone. Tiles are decoded by the JavaScript decoder here (a phone uses
 * Rust, off the JS thread), nothing is drawn, and the store is in memory. Read it for when
 * bytes become usable ground, not for CPU time. The throttle shares one rate between all
 * connections, which is what a cellular link does; a link limited per connection would
 * make parallel requests look better than this does.
 *
 * The tile server's address comes from EXPO_PUBLIC_TILE_URL and is never printed.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

import { latLonToWorld } from '../src/features/map/core/mercator';
import { computeRegionSpec } from '../src/features/map/core/region';
import type { CameraState, Viewport } from '../src/features/map/core/types';
import { createExplorationIndex } from '../src/features/map/core/exploration-index';
import { createH3Grid, realH3 } from '../src/features/map/core/h3-grid';
import { MapEngine, type MapRegion } from '../src/features/map/engine/map-engine';
import { BundleFetchByteSource } from '../src/features/map/tiles/bundle-fetch';
import { MemoryBundleResumeStore } from '../src/features/map/tiles/bundle-resume-store';
import { DecodingGeometrySource } from '../src/features/map/tiles/decode-source';
import { TerrariumElevationSource } from '../src/features/map/tiles/elevation-source';
import { MartinByteSource } from '../src/features/map/tiles/martin-source';
import { createTileByteStore, InMemoryTileDb } from '../src/features/map/tiles/sqlite-tile-store';
import { StreamingBundleSource } from '../src/features/map/tiles/streaming-bundle-source';
import { CachedGeometrySource } from '../src/features/map/tiles/tile-cache';
import {
  MartinTileBundleSource,
  TILE_BUNDLE_ANCHOR_ZOOM,
} from '../src/features/map/tiles/tile-bundle';
import { tilesCovering } from '../src/features/map/tiles/tile-math';

// ─── the throttle (child process) ────────────────────────────────────────────

interface Link {
  /** Megabits per second, shared by every connection. */
  readonly mbps: number;
  /** Added before the first byte of each response. */
  readonly latencyMs: number;
  /** Chance per megabyte that a connection is cut. */
  readonly dropPerMb: number;
  /** Chance that a request is answered 503. */
  readonly busy: number;
}

const LINKS: Record<string, Link> = {
  wifi: { mbps: 50, latencyMs: 20, dropPerMb: 0, busy: 0 },
  lte: { mbps: 10, latencyMs: 80, dropPerMb: 0, busy: 0 },
  poor: { mbps: 2, latencyMs: 300, dropPerMb: 0, busy: 0 },
  // A train: a usable rate, but connections die and the server is sometimes busy.
  flaky: { mbps: 6, latencyMs: 150, dropPerMb: 0.04, busy: 0.1 },
};

async function runThrottle(): Promise<void> {
  // `/planet/…` is the vector tileset and `/terrain/…` the DEM beside it (`terrainUrlFor`).
  const planet = process.env.EXPO_PUBLIC_TILE_URL!.replace(/\/+$/, '');
  const upstreams: Record<string, string> = {
    // `--planet` puts another server in front of the vector tiles: the map server's
    // replay server, for a wire format production does not serve yet.
    planet: process.env.SC_BENCH_PLANET || planet,
    terrain: planet.replace(/\/[^/]+$/, '/terrain'),
  };
  const link = JSON.parse(process.env.SC_BENCH_LINK!) as Link;
  const bytesPerMs = (link.mbps * 1e6) / 8 / 1000;
  // One bucket for the whole link: writers take turns, a slice at a time.
  let free = 0;
  let last = performance.now();
  const waiters: (() => void)[] = [];
  const SLICE = 16 * 1024;
  setInterval(() => {
    const t = performance.now();
    free = Math.min(free + (t - last) * bytesPerMs, bytesPerMs * 100);
    last = t;
    while (waiters.length && free > 0) {
      free -= SLICE;
      waiters.shift()!();
    }
  }, 4);
  const turn = () => new Promise<void>((resolve) => waiters.push(resolve));
  let sent = 0;
  let requests = 0;

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://throttle');
      if (url.pathname === '/__stats') {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ sent, requests }));
        return;
      }
      requests += 1;
      await new Promise((r) => setTimeout(r, link.latencyMs));
      if (Math.random() < link.busy) {
        response.writeHead(503, { 'retry-after': '1' });
        response.end('busy');
        return;
      }
      const headers = new Headers();
      for (const name of ['accept', 'range', 'if-range']) {
        const value = request.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
      const [, set, ...rest] = url.pathname.split('/');
      // `--v3`: a server that has no v4 route, which is what production is until it ships.
      if (!upstreams[set] || (process.env.SC_BENCH_V3 && rest[1] === 'v4')) {
        response.writeHead(404);
        response.end('unknown tileset');
        return;
      }
      const answer = await fetch(`${upstreams[set]}/${rest.join('/')}`, { headers });
      const out: Record<string, string> = {};
      for (const name of [
        'content-type',
        'etag',
        'content-range',
        'content-length',
        'accept-ranges',
      ]) {
        const value = answer.headers.get(name);
        if (value) out[name] = value;
      }
      response.writeHead(answer.status, out);
      if (!answer.body) {
        response.end();
        return;
      }
      const reader = answer.body.getReader();
      let gone = false;
      const hangUp = () => {
        gone = true;
        void reader.cancel().catch(() => {});
      };
      response.on('close', hangUp);
      // Bun does not close the response when the client goes away mid-body, only the
      // socket. Without this a download the app had stopped went on taking its share of
      // the link here, which no real link does.
      request.socket.on('close', hangUp);
      while (!gone) {
        const { done, value } = await reader.read();
        if (done) break;
        for (let at = 0; at < value.length && !gone; at += SLICE) {
          await turn();
          const piece = value.subarray(at, at + SLICE);
          if (Math.random() < (link.dropPerMb * piece.length) / 1e6) {
            gone = true;
            void reader.cancel().catch(() => {});
            response.destroy();
            return;
          }
          sent += piece.length;
          if (!response.write(piece)) {
            await new Promise<void>((resolve) => response.once('drain', () => resolve()));
          }
        }
      }
      response.end();
    })().catch(() => response.destroy());
  });
  server.listen(Number(process.env.SC_BENCH_PORT ?? 0), '127.0.0.1', () => {
    console.log(`PORT ${(server.address() as AddressInfo).port}`);
  });
}

// ─── the client ──────────────────────────────────────────────────────────────

interface Place {
  readonly lat: number;
  readonly lon: number;
  readonly zoom: number;
}

const PLACES: Record<string, Place> = {
  // Tokyo Station: one bundle, the densest there is (41 MB at z14).
  tokyo: { lat: 35.6812, lon: 139.7671, zoom: 16 },
  // The same city on the seam between two z10 anchors: two bundles for one view.
  'tokyo-edge': { lat: 35.7, lon: 139.9219, zoom: 16 },
  // A whole-neighbourhood view: more tiles of the same bundle.
  'tokyo-wide': { lat: 35.6812, lon: 139.7671, zoom: 14.5 },
  kyoto: { lat: 35.0116, lon: 135.7681, zoom: 16 },
  rainier: { lat: 46.8523, lon: -121.7603, zoom: 14 },
  oceanside: { lat: 33.1959, lon: -117.3795, zoom: 16 },
};

const VIEWPORT: Viewport = { width: 440, height: 956 };
const DATA_ZOOMS = { min: 0, max: 14 };
const MONTH = 30 * 24 * 60 * 60 * 1000;

interface Picture {
  readonly atMs: number;
  /** The finest tile zoom in the picture. */
  readonly tileZoom: number;
  /** View tiles with nothing drawn. */
  readonly holes: number;
  /** Share of the view's tiles drawn at the requested zoom. */
  readonly sharp: number;
  /** View tiles at the requested zoom that have buildings on them. */
  readonly built: number;
  readonly partial: boolean;
  readonly relief: boolean;
}

interface Run {
  readonly place: string;
  readonly link: string;
  readonly tiles: number;
  readonly pictures: readonly Picture[];
  /** First picture with anything on it. */
  readonly firstMs: number | null;
  /** First picture with no hole anywhere in the view. */
  readonly coveredMs: number | null;
  /** Half the view at the requested zoom. */
  readonly halfSharpMs: number | null;
  /** The whole view at the requested zoom. */
  readonly sharpMs: number | null;
  /** Every building the finished picture has. */
  readonly builtMs: number | null;
  /** `buildRegion` resolved: every tile whole, labels included. */
  readonly doneMs: number | null;
  readonly megabytes: number;
  readonly requests: number;
  readonly error?: string;
  readonly revisits?: readonly Revisit[];
}

/** The same view asked for again, once everything for it has been downloaded (`--revisit`). */
interface Revisit {
  /** `same map`: the engine that loaded it. `relaunch`: a new one over the same stores. `offline`: that, with no server. */
  readonly how: 'same map' | 'relaunch' | 'offline';
  readonly ms: number | null;
  /** Whether what came back was the whole view at the requested zoom, without a hole. */
  readonly whole: boolean;
  readonly requests: number;
  readonly megabytes: number;
}

async function startThrottle(link: Link) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--throttle'], {
    env: { ...process.env, SC_BENCH_LINK: JSON.stringify(link) },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const port = await new Promise<number>((resolve, reject) => {
    let text = '';
    child.stdout.on('data', (chunk: Buffer) => {
      text += chunk.toString();
      const match = /PORT (\d+)/.exec(text);
      if (match) resolve(Number(match[1]));
    });
    child.on('exit', () => reject(new Error('throttle exited before it was listening')));
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    stats: async () =>
      (await (await fetch(`${base}/__stats`)).json()) as { sent: number; requests: number },
    stop: () => child.kill(),
  };
}

function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return Promise.resolve(new Uint8Array(createHash('sha256').update(bytes).digest()));
}

/** The app's source chain (`config.ts`), with in-memory stores and the JS decoder. */
/** The two stores a phone keeps on disk. One pair shared by two engines is a relaunch. */
interface Disk {
  readonly tiles: InMemoryTileDb;
  readonly terrain: InMemoryTileDb;
}
const emptyDisk = (): Disk => ({ tiles: new InMemoryTileDb(), terrain: new InMemoryTileDb() });

function createEngine(base: string, disk: Disk = emptyDisk()): MapEngine {
  const source = new CachedGeometrySource(
    new DecodingGeometrySource(
      new BundleFetchByteSource({
        coarseUpstream: new MartinByteSource(`${base}/planet`),
        bundleUpstream: new StreamingBundleSource(
          `${base}/planet`,
          async () => new MemoryBundleResumeStore(),
          sha256
        ),
        store: createTileByteStore({ openDb: async () => disk.tiles }),
        sourceId: 'bench',
        anchorZoom: TILE_BUNDLE_ANCHOR_ZOOM,
        ttlMs: MONTH,
      })
    ),
    160
  );
  const elevation = new TerrariumElevationSource(
    new BundleFetchByteSource({
      coarseUpstream: new MartinByteSource(`${base}/terrain`),
      bundleUpstream: new MartinTileBundleSource(`${base}/terrain`),
      store: createTileByteStore({ openDb: async () => disk.terrain }),
      sourceId: 'bench-terrain',
      anchorZoom: TILE_BUNDLE_ANCHOR_ZOOM,
      ttlMs: MONTH,
    }),
    // Nothing is drawn here, so the DEM is fetched (it competes for the link) and not decoded.
    () => null
  );
  if (process.env.SC_BENCH_NO_WANT) {
    // As it was before the map said which downloads it wants: a stream runs to its end
    // whoever is waiting, and waiters are only ordered newest first.
    (source as { want?: unknown }).want = undefined;
  }
  return new MapEngine({ source, elevation, grid: createH3Grid(realH3()), dataZooms: DATA_ZOOMS });
}

function pictureOf(region: MapRegion, wanted: number, tiles: number, atMs: number): Picture {
  const holes = region.holes?.length ?? 0;
  // A part's zoom from the ground it owns: a z14 tile is 2^-14 of the world across.
  let sharpTiles = 0;
  let built = 0;
  const seen = new Set<string>();
  for (const part of region.geometry.parts) {
    if (!part.rect) continue;
    const z = Math.round(-Math.log2(part.rect.maxX - part.rect.minX));
    const key = `${z}/${part.rect.minX}/${part.rect.minY}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (z !== wanted) continue;
    sharpTiles += 1;
    if (part.buildings.count > 0) built += 1;
  }
  return {
    atMs: Math.round(atMs),
    tileZoom: region.spec.tileZoom,
    holes,
    sharp: tiles ? Math.min(1, sharpTiles / tiles) : 1,
    built,
    partial: !!region.partial,
    relief: region.elevation != null,
  };
}

/** Somewhere the map was looking, and for how long, before it moved to the place measured. */
interface Before {
  readonly place: string;
  readonly seconds: number;
}

async function measure(
  placeName: string,
  linkName: string,
  timeoutMs: number,
  before?: Before,
  revisit = false
): Promise<Run> {
  const place = PLACES[placeName];
  const link = LINKS[linkName];
  const throttle = await startThrottle(link);
  const warn = console.warn;
  console.warn = () => {};
  let stopped = false;
  try {
    const disk = emptyDisk();
    const engine = createEngine(throttle.base, disk);
    if (before) {
      // A pan: the first place is still downloading when the map moves on. What is
      // measured is how long the second place takes with those downloads in its way.
      const from = PLACES[before.place];
      void engine
        .buildRegion(
          {
            camera: { center: latLonToWorld({ lat: from.lat, lon: from.lon }), zoom: from.zoom },
            viewport: VIEWPORT,
            exploration: createExplorationIndex([]),
            explorationVersion: 0,
          },
          undefined,
          () => {}
        )
        .catch(() => {});
      await new Promise((r) => setTimeout(r, before.seconds * 1000));
    }
    const camera: CameraState = {
      center: latLonToWorld({ lat: place.lat, lon: place.lon }),
      zoom: place.zoom,
    };
    const spec = computeRegionSpec(camera, VIEWPORT, { dataZooms: DATA_ZOOMS });
    const tiles = tilesCovering(spec.rect, spec.tileZoom).length;
    const pictures: Picture[] = [];
    const started = performance.now();
    const note = (region: MapRegion) =>
      pictures.push(pictureOf(region, spec.tileZoom, tiles, performance.now() - started));
    let doneMs: number | null = null;
    let error: string | undefined;
    const build = engine
      .buildRegion(
        {
          camera,
          viewport: VIEWPORT,
          exploration: createExplorationIndex([]),
          explorationVersion: 0,
        },
        undefined,
        note
      )
      .then((region) => {
        if (region && !region.partial) doneMs = Math.round(performance.now() - started);
        if (region) note(region);
      })
      .catch((e: unknown) => {
        error = String(e).replace(/https?:\/\/\S+/g, '<url>');
      });
    await Promise.race([build, new Promise((r) => setTimeout(r, timeoutMs))]);
    // A region with holes keeps retrying on its own: give it the rest of the time.
    while (doneMs === null && !error && performance.now() - started < timeoutMs) {
      await new Promise((r) => setTimeout(r, 250));
      const last = pictures.at(-1);
      if (last && !last.partial && last.holes === 0 && last.sharp === 1) {
        doneMs = last.atMs;
      }
    }
    const { sent, requests } = await throttle.stats();
    const first = (test: (p: Picture) => boolean) => pictures.find(test)?.atMs ?? null;
    const revisits: Revisit[] = [];
    if (revisit && doneMs !== null) {
      // The cache: the same view again must cost no request, from the engine that loaded it,
      // from a new one over the same stores (the app relaunched), and with no server at all.
      const again = async (how: Revisit['how'], map: MapEngine): Promise<void> => {
        const was = stopped ? null : await throttle.stats();
        const from = performance.now();
        let whole = false;
        let ms: number | null = null;
        const built = map
          .buildRegion(
            {
              camera,
              viewport: VIEWPORT,
              exploration: createExplorationIndex([]),
              explorationVersion: 0,
            },
            undefined,
            () => {}
          )
          .then((region) => {
            if (!region) return;
            ms = Math.round(performance.now() - from);
            const picture = pictureOf(region, spec.tileZoom, tiles, ms);
            whole = !picture.partial && picture.holes === 0 && picture.sharp === 1;
          })
          .catch(() => {});
        await Promise.race([built, new Promise((r) => setTimeout(r, 20_000))]);
        const now = stopped ? null : await throttle.stats();
        revisits.push({
          how,
          ms,
          whole,
          requests: now && was ? now.requests - was.requests : 0,
          megabytes: now && was ? Math.round((now.sent - was.sent) / 1e5) / 10 : 0,
        });
      };
      await again('same map', engine);
      // The view is whole before its bundle is: the rest of the anchor's tiles are still
      // arriving, and a tile's last row is written when its stream ends. A relaunch before
      // that resumes the download, which is another question than the one asked here.
      for (let quiet = 0, last = -1; quiet < 6;) {
        await new Promise((r) => setTimeout(r, 250));
        const { sent: now } = await throttle.stats();
        quiet = now === last ? quiet + 1 : 0;
        last = now;
      }
      engine.release();
      const relaunched = createEngine(throttle.base, disk);
      await again('relaunch', relaunched);
      relaunched.release();
      throttle.stop();
      stopped = true;
      await new Promise((r) => setTimeout(r, 300));
      const offline = createEngine(throttle.base, disk);
      await again('offline', offline);
      offline.release();
    }
    // A region with holes retries for as long as its map is there, and this process goes
    // on to measure other places: say the map is gone.
    engine.release();
    return {
      place: placeName,
      link: linkName,
      tiles,
      pictures,
      firstMs: first(() => true),
      coveredMs: first((p) => p.holes === 0),
      halfSharpMs: first((p) => p.sharp >= 0.5),
      sharpMs: first((p) => p.sharp === 1 && p.holes === 0),
      builtMs:
        doneMs === null ? null : first((p) => p.sharp === 1 && p.built >= pictures.at(-1)!.built),
      doneMs,
      megabytes: Math.round(sent / 1e5) / 10,
      requests,
      error,
      revisits: revisit ? revisits : undefined,
    };
  } finally {
    if (!stopped) throttle.stop();
    // Downloads still running (a timed-out run, the rest of a bundle) fail when the throttle
    // goes, and say so a moment later: let them before the warnings come back on.
    await new Promise((r) => setTimeout(r, 300));
    console.warn = warn;
  }
}

const seconds = (ms: number | null) =>
  ms === null ? '   —  ' : `${(ms / 1000).toFixed(1).padStart(5)}s`;

function row(run: Run, before?: Run): string {
  const cell = (
    key: 'firstMs' | 'coveredMs' | 'halfSharpMs' | 'sharpMs' | 'builtMs' | 'doneMs'
  ) => {
    const now = run[key];
    const then = before?.[key];
    const delta =
      now !== null && then != null && then > 0
        ? ` (${now <= then ? '-' : '+'}${Math.abs(Math.round((100 * (now - then)) / then))}%)`.padEnd(
            8
          )
        : before
          ? '        '
          : '';
    return seconds(now) + delta;
  };
  return (
    `${run.place.padEnd(11)} ${run.link.padEnd(6)} ${String(run.tiles).padStart(3)} tiles  ` +
    `first ${cell('firstMs')} covered ${cell('coveredMs')} half sharp ${cell('halfSharpMs')} ` +
    `sharp ${cell('sharpMs')} built ${cell('builtMs')} done ${cell('doneMs')} ` +
    `${String(run.pictures.length).padStart(3)} pictures ${run.megabytes.toFixed(1).padStart(6)} MB ` +
    `${run.requests} req${run.error ? `  ERROR ${run.error}` : ''}`
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--throttle')) return runThrottle();
  if (!process.env.EXPO_PUBLIC_TILE_URL) {
    console.error('EXPO_PUBLIC_TILE_URL is unset — `set -a && . ./.env.local && set +a` first.');
    process.exit(1);
  }
  const value = (flag: string) => {
    const at = args.indexOf(flag);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const planet = value('--planet');
  if (planet) process.env.SC_BENCH_PLANET = planet.replace(/\/+$/, '');
  if (args.includes('--v3')) process.env.SC_BENCH_V3 = '1';
  if (args.includes('--no-want')) process.env.SC_BENCH_NO_WANT = '1';
  // `--after tokyo-wide:4`: look at that place for four seconds first, then move.
  const after = value('--after')?.split(':');
  const cameFrom: Before | undefined = after
    ? { place: after[0], seconds: Number(after[1] ?? 3) }
    : undefined;
  if (cameFrom && !PLACES[cameFrom.place]) throw new Error(`unknown place ${cameFrom.place}`);
  const serve = value('--serve');
  if (serve) {
    // The throttle alone, for an app to load through: a simulator build whose
    // EXPO_PUBLIC_TILE_URL is http://127.0.0.1:<port>/planet loads like a phone on that link.
    if (!LINKS[serve]) throw new Error(`unknown link ${serve}`);
    process.env.SC_BENCH_LINK = JSON.stringify(LINKS[serve]);
    process.env.SC_BENCH_PORT = value('--port') ?? '8090';
    return runThrottle();
  }
  const places = (value('--places') ?? 'tokyo').split(',');
  const links = (value('--links') ?? 'lte').split(',');
  const timeoutMs = Number(value('--timeout') ?? 240) * 1000;
  const compare = value('--compare');
  const before: Run[] = compare ? JSON.parse(await readFile(compare, 'utf8')) : [];
  for (const name of places) if (!PLACES[name]) throw new Error(`unknown place ${name}`);
  for (const name of links) if (!LINKS[name]) throw new Error(`unknown link ${name}`);

  const runs: Run[] = [];
  for (const link of links) {
    for (const place of places) {
      const run = await measure(place, link, timeoutMs, cameFrom, args.includes('--revisit'));
      runs.push(run);
      console.log(
        row(
          run,
          before.find((b) => b.place === place && b.link === link)
        )
      );
      for (const r of run.revisits ?? []) {
        console.log(
          `    again, ${r.how.padEnd(8)} ${seconds(r.ms)}  ${r.whole ? 'whole' : 'NOT WHOLE'}` +
            `  ${r.requests} req  ${r.megabytes} MB`
        );
      }
      if (args.includes('--pictures')) {
        for (const p of run.pictures) {
          console.log(
            `    ${seconds(p.atMs)}  z${p.tileZoom}  holes ${p.holes}  sharp ${(100 * p.sharp).toFixed(0)}%` +
              `${p.partial ? '  partial' : ''}${p.relief ? '  relief' : ''}`
          );
        }
      }
    }
  }
  const out = value('--json');
  if (out) await writeFile(out, JSON.stringify(runs, null, 2));
  process.exit(0);
}

await main();
