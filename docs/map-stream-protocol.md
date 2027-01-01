# Map tile streams (SCB2, SCB3, SCB4)

The client and `unrealJune/streetCryptid-map-server` share this additive protocol.
SCB1 `/bundle/v1` remains supported for older clients. A v2 404/405 triggers
explicit client compatibility fallback; corruption, 429, and 5xx do not.

## Privacy and request

`GET {sourceUrl}/bundle/v2/{x10}/{y10}/{tileZoom}` accepts only the fixed z10
anchor and requested data zoom (11-14). Never send a target child coordinate,
viewport, arbitrary tile list, or target-dependent order. Every stage includes
the complete deterministic descendant square, including known-empty tiles.
Coarse raw XYZ requests remain limited to z0-10.

Requests use `Accept: application/vnd.streetcryptid.tile-stream`. Responses use
that Content-Type, a strong dataset/representation-versioned ETag,
`Accept-Ranges: bytes`, and `Cache-Control: public, max-age=86400, no-transform`.
There is **no HTTP Content-Encoding**: gzip is internal to each frame so HTTP
range offsets always refer to the same encoded bytes.

## Wire format

All integers are unsigned big-endian. The header is 20 bytes:

| Offset | Bytes | Value                  |
| -----: | ----: | ---------------------- |
|      0 |     4 | ASCII `SCB2`           |
|      4 |     1 | Version `2`            |
|      5 |     1 | Fixed anchor zoom `10` |
|      6 |     1 | Requested data zoom    |
|      7 |     1 | Reserved, zero         |
|      8 |     4 | Anchor X               |
|     12 |     4 | Anchor Y               |
|     16 |     4 | Stage count            |

For z14 the stages are `[13, 14]`; other zooms have a single stage at that zoom.
Each stage frame contains:

| Bytes | Value                                          |
| ----: | ---------------------------------------------- |
|     4 | Compressed payload length                      |
|     4 | Uncompressed SCB1 length                       |
|    32 | SHA-256 of the uncompressed SCB1 bytes         |
|     N | Deterministically gzipped complete SCB1 bundle |

The contained SCB1 header specifies the actual stage zoom. Its anchor, tile
count, row-major descendants, sizes and absence of trailing bytes must validate.
Raw stages are capped at 64 MiB and compressed stages at 65 MiB. The entire
response is capped at `20 + 2 * (40 + 65 MiB)`. The expected stage count and
per-stage hashes detect truncated or corrupt responses; no incomplete stage
becomes a completed tile-cache entry.

Cold z14 generation sends and flushes the complete z13 stage before constructing
z14. The engine can paint a sharp coarse preview at the requested camera while
detail continues; the preview's data zoom remains honestly z13. The entire fixed
request continues even after the target tile appears.

## SCB3 and SCB4: tiles readable as they arrive

SCB2 gzips a whole stage, so nothing in it can be read until the stage ends. SCB3
(`/bundle/v3`, `application/vnd.streetcryptid.tile-stream3`) and SCB4 (`/bundle/v4`,
`application/vnd.streetcryptid.tile-stream4`) keep the request, the privacy rule, the 20-byte
header (magic `SCB3` / `SCB4`, version byte 3 / 4), the ETag and the range rules, and change
the frame. A stage frame is a 40-byte prefix and then an SCB1 body sent as it is:

| Bytes | Value                                                |
| ----: | ---------------------------------------------------- |
|     4 | Payload length                                       |
|     1 | Stage zoom                                           |
|     1 | Part code                                            |
|     2 | Reserved, zero                                       |
|    32 | SHA-256 of the payload                               |
|     N | SCB1 body, flags `0x01`: each entry is a gzip member |

Inside the body every tile is a `u32` length and its own gzip member (`0xFFFFFFFF` for a
known-empty tile), in the same row-major order. The client reads a tile the moment its entry
is complete (`EntryScan` in `bundle-stream.ts`) and checks the stage hash when the stage ends;
a stage that fails its hash fails the download, and tiles already shown from it are replaced
by the retry.

Part codes: `0` full, `1` structure, `2` labels, `3` ground, `4` buildings.

| Request | SCB3 stages                         | SCB4 stages                                       |
| ------- | ----------------------------------- | ------------------------------------------------- |
| z14     | z13 full, z14 structure, z14 labels | z13 ground, z14 ground, z14 buildings, z14 labels |
| z11-13  | one stage, full                     | one stage, full (no `building` layer)             |

SCB4 never sends `structure`. Its stages are slimmed: only the layers and keys the client
reads are sent, a layer left with no features is omitted, and a tile's parts are separate MVT
tiles: the decoder inflates each and reads them end to end as one tile (`concatTileParts`). The
order is what a dense city needs: Tokyo's z14 request is 2.5 MB to a sharp z13 ground, 10.0 MB
to z14 streets (28.2 MB in SCB3), 25.1 MB to buildings and 34.7 MB in all (41.0 MB). The ETag
carries the slimming-rules revision (`...-slim1:`), so a change to what is kept invalidates
resume journals cleanly.

The client asks v4 first. A 404 or 405 means a server that does not have it yet: the client
asks v3 for that bundle and for the next six hours (`V4_RETRY_MS`), then asks v4 again. Nothing
else is a reason to ask an older version: corruption, 429 and 5xx are retried on the version
that failed. `/bundle/v1` is no longer requested for vector tiles by anything, scripts
included; terrain (`/terrain/bundle/v1`) is its only caller.

A bundle is stored as up to three rows per tile: the first part under the source id, then
`#buildings` and `#labels` (`bundle-fetch.ts`). Rows of one download share one `fetchedAt`, and
a tile is whole only when its labels row is at least as new as its first row, so a refresh
that stopped part way never reads as a complete tile. Rows without their labels row are drawn
as a preview while the tile is fetched; they are never returned as the tile, offline included.
A download that is tried again replays the stages it already had, and may be answered in the
other format: a stage seen twice is stored once, and a first part that differs from the one
before it (`structure` after `ground`) starts the tile over.

## Resume and durability

The app journals transport prefixes in `streetcryptid.tile-downloads.db` in
256 KiB chunks, independently of `streetcryptid.tiles.db`. Complete validated
stages are persisted through the existing complete-bundle store. A dropped
transfer retains its incomplete transport prefix, not partially decoded tiles.

A retry sends `Range: bytes=<persisted-length>-` and `If-Range: <etag>`.

- A 206 must have the same strong ETag and an exact Content-Range starting at
  the saved byte count and ending at the representation's last byte.
- A 200 discards the old prefix before decoding the new representation.
- A 416 is accepted only with the saved ETag and
  `Content-Range: bytes */<persisted-length>`; the complete local stream must
  still validate. This handles a crash after the last journal write.
- Invalid framing/hash/range metadata discards the journal.
- Successful completion removes the transport journal.

Journals are capped at 256 MiB total and expire after 24 hours. Eviction removes
whole journals. If native SQLite is unavailable, the app warns and uses bounded
in-memory resume; across-process resume is then unavailable.

Two simultaneous transfers are admitted process-wide. Headers have a
60-second deadline, each reader wait has a 45-second no-progress deadline, and a
transfer has a ten-minute total budget. Native cancellation is not awaited
unboundedly. Server cached objects support single HTTP ranges and If-Range; a
cold range request may finish generating the object before responding.

### Which two transfers run

The map says which bundles the region on screen wants (`TileBundleUpstream.want`),
once per region build and again on each retry, for every bundle of the region
together. A transfer wanted more than 750 ms before the newest one in line is
stale: the app aborts its request mid-body, keeps the journal, and does not
start it again while a fresher transfer is running or waiting. It then resumes
with `Range` + `If-Range` as above. A transfer nobody wanted (idle warming) is
stale beside any that somebody did.

What the server does with this pattern (map server 0.9.0, read from
`serveStream`):

- A build is detached from its request. An abort during a build does not stop
  it; the whole stream is stored, and the later ranged request is a cache hit.
- A ranged request for a bundle that has left the cache is a full rebuild and
  is not progressive: the first byte arrives after the whole stream exists, so
  seconds for dense z14, inside the 60-second header deadline. The ETag is
  derived from the dataset and anchor, so `If-Range` still matches.
- A resume sent while the original build is still running waits for that
  build. The app does not resume at once: a stale transfer waits for the
  fresher ones to finish.

## Rollout

Deploy the server first to enable v2; old app binaries continue using v1.
New app code can also precede the deployment, but will explicitly fall back to
the old all-at-once transport. The protocol does not require a native API change;
the app uses SDK 57's named `expo/fetch`, existing Expo SQLite/Crypto, and the
small pure-JS `fflate` gzip decoder.

The hex shimmer and cold-locate zoom cap work independently of server rollout.
Uncovered destinations open no closer than z15, while covered destinations keep
their chosen zoom. Progressive/resume behavior must still be exercised on
physical iOS/Android devices under network loss before claiming device speedups.
Idle neighbor/friend warming is also capped at camera z15 so speculative work
does not fetch 256-tile detail bundles behind the foreground view.
