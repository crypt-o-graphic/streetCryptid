# Developer observability (OTEL) — "who dropped my ping?"

A self-hosted OpenTelemetry stack that receives **traces, logs and span-derived metrics from every
component of streetCryptid**: the app's JS layer, the native Rust core (`iroh-location`, including
iroh's own relay/`net_report`/magicsock diagnostics), and the
[trail-stash](https://github.com/unrealJune/trail-stash) server.

It answers two different questions, and it is worth knowing which one you have:

1. **"Where did this ping die?"** — follow one envelope across device A → stash → devices B/C/D.
   That is the correlation model and the cookbook below, and the `ping flow` dashboard.
2. **"Why is this phone doing nothing at all?"** — the harder one, because a phone that has stopped
   being woken emits no spans, no logs and no errors. It looks exactly like a phone whose owner is
   sitting still. That is what `device.health`, the metrics pipeline and the
   `device health` dashboard are for; see [Reading silence](#reading-silence).

**Strippable, and provably so.** `EXPO_PUBLIC_DEV_TELEMETRY=1` is what compiles telemetry into the
app at all: without it `metro.config.js` resolves `@/features/dev/telemetry` to `index.noop.ts` and
the encoder, shipper, journal and console bridge are **not in the bundle**. The mobile Rust core has
the same property via `--no-default-features`.

**But it is currently ON for every profile, `production` included** — deliberately and temporarily,
because production _is_ TestFlight for us right now and the phones we debug are the ones we install
the store build on. `scripts/check-release-telemetry.mjs` fails CI if a store-bound profile enables
telemetry _without_ a matching entry in its `ACKNOWLEDGED` map; the entry there records why and what
ends it. Deleting that entry is how the exception gets revoked — the check re-arms immediately.
Before the app reaches anyone outside our own TestFlight group this has to be settled one way or the
other: strip it, or declare the collection in App Store Connect and the privacy policy.

## Quick start

```sh
cd infra/otel
docker compose up -d
```

- Grafana: <http://localhost:3000> (anonymous admin — LAN-only dev tool). Both dashboards are
  provisioned from `grafana/`, so a fresh stack comes up with them already loaded — edits made in
  the UI are overwritten on restart, so commit them to `grafana/dashboards/`.
- Collector OTLP intake: `http://<lan-ip>:4318` (HTTP) / `:4317` (gRPC)

Retention: traces 7 days (Tempo), logs 30 days (Loki), span-derived metrics 90 days (Prometheus).
The split is deliberate — traces are big and are only ever read while investigating something
recent; the metrics are what answer "when did this last work?", which is usually asked days later.

Point the components at it (use the machine's **LAN IP**, not `localhost` — phones must reach it):

| Component              | How                                                                                                                                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| App (JS + native core) | `.env.local`: `EXPO_PUBLIC_DEV_TELEMETRY=1` **and** `EXPO_PUBLIC_OTEL_ENDPOINT=http://192.168.1.10:4318` — restart Metro (both are inlined at bundle time). every profile in `eas.json` currently sets them, `production` included — see **Developer-only** above. |
| trail-stash            | env `OTEL_EXPORTER_OTLP_ENDPOINT=http://<host>:4318` (Helm: `config.otel.endpoint`). Dormant when unset.                                                                                                                                                           |

## The correlation model

Location payloads are E2E-encrypted and the stash is ciphertext-blind, so **no single W3C trace
context can ride a ping end-to-end** — the pipe itself (iroh-docs set reconciliation and the
live engine's broadcast of each insert) carries no headers, and the stash couldn't read one anyway.

Instead, every party stamps its spans with **join attributes** it can legitimately observe:

| Attribute        | What it is                                                                                                                                              | Who sees it                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `sc.entry_hash`  | First 10 hex chars of the blake3 of the _sealed envelope_ — identical to the iroh-blobs content hash of the docs entry                                  | sender, stash, receivers                           |
| `sc.author`      | Short endpoint id of the sender                                                                                                                         | everyone in the pool (+ stash, from the entry key) |
| `sc.seq`         | The fix's monotonic sequence number                                                                                                                     | sender, stash (entry key), receivers               |
| `sc.namespace`   | Short trail namespace id                                                                                                                                | stash, namespace members                           |
| `sc.drop_reason` | Why a fix will never reach the wire / the UI (`sampling-suspended`, `outbox-overflow`, `coalesced`, `engine-not-running`, `unknown-or-removing-author`) | the device that dropped it                         |

Real parent/child trace context flows only where a real channel exists:

- **within one app operation**: explicit context propagation groups a background location wake or
  backfill under one root span (Hermes has no reliable `AsyncLocalStorage`, so this is deliberately
  passed through each async boundary).
- **app → native core**: Android and iOS pass `traceparent` over the Expo/UniFFI bridge, so
  `trail.sync` remains in the app operation's trace while retaining its own `streetcryptid-core`
  service identity. Publishing is native end to end (`engine.ingest` → `publish.fix` →
  `docs.write`, then `trail.push` from the same drain), so it roots its own trace.
- **app → stash control API**: the app sends `traceparent`; the stash's `http.request` span
  parents on it (one trace covers register round-trips).

Every span also carries `service.name` (`streetcryptid-app`, `streetcryptid-core`, `trail-stash`)
and `service.instance.id` (short endpoint id) — so "device A" vs "device B" is always one filter.

## From a friend's dot to their phone (`fleet.py`, `who.py`)

A friend card shows **TELEMETRY ID** when Settings → "Show friend connection details" is on: the
first ten hex of that friend's endpoint id, which is exactly their `service.instance.id`
(`core/telemetry-id.ts` is the one place both sides spell it). Tap it to copy. Nothing new is
collected for this: the id is a prefix of a public key the friend card already holds, and it is
already on every span and envelope header. It changes only when the friend reinstalls and re-pairs,
and then the card holds the new one.

```sh
python3 scripts/telemetry/fleet.py            # every phone: model, build, heard / published / pulled
python3 scripts/telemetry/who.py 84f86b144a   # one phone: pipeline, device.health + flags, endings, contacts
```

`who.py` reads, in order: when the phone last said anything and on which build (marked when it is
behind the fleet's newest); when each pipeline stage (`location.runtime` → `engine.*` →
`trail.push` / `friend.pull` → `peer.contact`) last ran; the newest `device.health`, with the
[Reading silence](#reading-silence) mismatches turned into `!!` lines; crashes, stalls and
`app.previous_run` endings; and which phones it reached and which reached it. Both read **span
metrics** (`pq.sh`) for anything "last", because a limited Tempo search does not reliably return
the newest spans. A metric series born inside the window is counted at its first sample, since
`increase()` reads a span emitted once as zero. Every stage stopping at the same moment with no
ending span is a phone that stopped existing, not one that misbehaved: dead battery, powered off,
force-stopped or uninstalled. Nothing on the phone could have recorded that.

## The story of one ping (span map)

```
device A                                stash                       device B
────────                                ─────                       ────────
bg.refresh         (the OS-scheduled periodic wake; bg.refresh.expired if iOS cut it short)
│                  NOTE: capture no longer routes through JS at all — the location wake runs
│                  natively (BackgroundLocationRuntime -> gate/outbox/drain in Rust) and emits
│                  no JS span. `wake.*` on device.health is what counts those; there is no
│                  `bg.wake` span any more, and no `bg.backfill`.
└ bg.dispatch      (branch: mounted | headless)
  └ engine.stamp   (call, motion, fix_state_before, fix_state)  ─ native; at the decision, BEFORE the push
  └ own_log.visited_batch (batch, accepted, recorded)  ─ native; the earlier positions of a batched delivery (Core Location, or Android at speed), exploration hexes only, never published
  └ engine.ingest  (motion, fix_state_before, fix_state, decision, sc.drop_reason?, fix.accuracy_m, fix.accuracy_bucket)
    └ outbox.enqueue (coalesced / overflow?)
    └ outbox.drain   (published/retained, publish.failed reason)
      └ publish.fix        (sc.seq)
        └ docs.write       (sc.entry_hash, sc.envelope, dropped, sc.drop_reason?, dropped_peers?)  ─ LOCAL replica; live engine broadcasts it
      └ session.recover    (desynced, primed, advanced, restarted, requested, withdrawn, await_prekey, no_key, owed_introductions, control_written)  ─ §4.6, once per drain
      └ trail.push         (entries_sent, finished, push.budget_ms, push.durable_via)  ─ reconciliation ─►  stash.entry.received (sc.entry_hash)
        ├ trail.push.live       (waiting on the node lock)
        ├ trail.push.open       (doc handle + event subscription)
        ├ trail.push.start_sync (peers)
        ├ trail.push.wait       (budget_ms, ended, events, pending, settled_ms?, held?, held_finished?)  ─ the only phase the 30 s deadline bounds
        ├ trail.push.roles      (recipient/delivery store reads for peer.role)
        ├ trail.push.report     (peers; per-peer path labels)
        ├ trail.push.peer  (sc.peer, peer.role, peer.outcome, peer.held_at_cut?)
        ├ peer.contact     (send, per peer that finished)
        └ trail.content.upload (stash blob PUT; stash opted in only)
      └ trail.push.deferred (push.budget_ms)  ─ iOS: sealed, no background time left to push; instead of trail.push
                                                        replica watch: peer.contact (recv, from_author?)
                                                                  └ trail.sync.app (recovered)
                                                                    └ fix.received.app (sc.seq, fix_state, published_delta_s, transport_path, transport_peer?)
```

There is one location transport: the author's iroh-docs namespace. `docs.write` puts the sealed
envelope in the local replica, and iroh-docs' live engine broadcasts that insert to every peer
syncing the namespace at that moment (every namespace is put into the live engine at node start).
`trail.push` — a reconciliation the drain opens with the stash and the pool after each publish — is
what carries it to anyone who was not. A `publish.fix` with no `trail.push` after it from the same
device is a fix that only reached peers that happened to be connected.

A friend's entry lands in our replica three ways — their push, the live broadcast, or our pull
(`trail.sync`, `friend.pull`) — and the replica watch reports each delivery exactly once, as one
`peer.contact{dir=recv}` per serving peer. The app then reads the replica, and `fix.received.app`
says what it surfaced: `transport_path` is `docs` when a named peer delivered the slot since the
last read (`transport_peer` is that peer) and `sync` when the slot was already in the replica.

**`publish.fix` is emitted only by the native drain.** Before 2026-09-05 it was a JS span, so the
native drain reached the wire without ever opening one and two of three devices showed none for
48 hours while publishing hundreds of envelopes; counts across that date are not comparable. Since
the docs-only transport (2026-11) there is no JS publish path at all, so the span is complete by
construction. Native spans carry no `device.id`: key queries on `service_instance_id`.

`publish.fix` also carries the envelope's own account of itself: `fix_state` (1 live, 2 parked,
3 no-fix — `FIX_STATE_*`, 0 when the sender predates the field), `published_delta_s` (seconds
between the position being measured and the envelope being sealed) and `payload_ts`. Those are the
two clocks: a gap in a friend's trail can be read back to whether the sender was parked or had
stopped running, which `payload_ts` alone can never say, because a heartbeat deliberately preserves
the original timestamp.

The stash never wakes device B. B pulls on its own schedule — a Core Location wake, the native
refresh, the two-hourly push wake unless its owner turned it off — so a gap of up to one interval between a
push and the friend seeing it is normal rather than a fault.

### Spans that fire when the pipeline does NOT run

These exist because their absence was indistinguishable from a phone that was never woken. None of
them describe a ping; all of them describe why there wasn't one.

| Span                                                   | Says                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `device.health`                                        | the periodic liveness record — OS permissions, task registration, `last_*_age_ms`                                                                                                                                                                                                                                              |
| `storage.degraded`                                     | persistence fell back to memory; nothing this device saves survives a restart                                                                                                                                                                                                                                                  |
| `outbox.load` (`sc.drop_reason=outbox-*`)              | the durable queue was unreadable, so every fix waiting in it is gone                                                                                                                                                                                                                                                           |
| `cadence.rearm`                                        | the OS refused a cadence change, so sampling is pinned at an interval nobody chose                                                                                                                                                                                                                                             |
| `engine.failed`                                        | `doFlush` / `heartbeat` threw; the engine is in `error` and only the UI knew                                                                                                                                                                                                                                                   |
| `bg.selfheal` (`sharing-disabled` / `already-running`) | the self-heal ran and had nothing to do — distinct from never running                                                                                                                                                                                                                                                          |
| `bg.session` (`precheck-empty`)                        | a headless wake found an empty outbox — distinct from no wake at all                                                                                                                                                                                                                                                           |
| `revive.arm` (`outcome`)                               | whether the iOS tripwire is actually armed, rather than only believed to be — `armed` \| `throttled` \| `task-undefined` \| `unavailable` \| `failed`                                                                                                                                                                          |
| `device.health` (`sharing.muted`)                      | this phone believes it is sharing and cannot — `foreground-permission` \| `background-permission` \| `location-task-stopped` \| `no-recipients`                                                                                                                                                                                |
| `location.runtime` (`location.event`)                  | the native location runtime describing itself, JS or no JS (iOS, and Android's foreground service) — see [below](#is-core-location-delivering-locationruntime)                                                                                                                                                                 |
| `friend.pull` (`pull.outcome`)                         | a native receive-side pull and what it cost against the OS's background allowance — see [below](#is-the-background-pull-safe-friendpull)                                                                                                                                                                                       |
| `app.init.timeout` (`trigger`)                         | an init attempt outlived the 30 s watchdog — `watchdog` (its timer) or `foreground` (judged by the clock on resume, since a backgrounded Android app's timers do not run). Once per attempt                                                                                                                                    |
| `app.catch_up` (`trigger`, `outcome`)                  | how long an open showed friends as updating, waiting for the newest positions (`wait_ms`): `current` \| `timeout` (12 s, what we hold is shown as it is; 3 s until 2027-01) \| `no-friends` \| `unavailable`; `friends_in` / `self_in` say which half was missing, `friends_early` how many friends were shown before the rest |
| `app.init.step` (`init.step`, `outcome`)               | a post-ready step (`profiles` / `stash-grant` / `pairing-poll`): `ok` \| `error` \| `overrun` (still running at 20 s, sent while it runs) \| `late` \| `abandoned` (shutdown)                                                                                                                                                  |
| `pairing.poll.stalled` (`gen`)                         | one pairing poll ran past 20 s and was released so it no longer blocks pairing; the native call it was waiting on never answered                                                                                                                                                                                               |
| `pairing.poll.late` (`gen`)                            | a stalled poll came back after a newer one; its drained events were handled, its session list was not                                                                                                                                                                                                                          |

### Spans that say what the phone and its human were doing

A pairing is the one pipeline driven end to end by two people and two thumbs, and for a long time
none of what they did was recorded. On 2026-09-13 three pairings failed in ninety seconds and the
reconstruction needed: a burst of unrelated Skia deprecation warnings (to infer that a phone had
been sent to the home screen), the native core's `iroh endpoint bound` line in Loki (to infer that
the node had been rebuilt), and a friend count that was only observable as a side effect of
`trail.sync.app`'s `sync.peers`. All three are first-class spans now.

| Span                  | Says                                                                                                                                                                                                                                                                                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app.lifecycle`       | the app changed foreground state — `app.from` / `app.to` / `app.state_ms`, and `app.left_foreground` for the one that ends everything in flight                                                                                                                                                                                           |
| `node.rebind`         | the iroh endpoint was destroyed and rebuilt: `trigger`, plus the `sessions_destroyed` / `session_states` / `friends` it took with it                                                                                                                                                                                                      |
| `pair.stand_down`     | the pairing screen was left — `candidate_states` is what it was about to walk out on, `spared` is what it declined to cancel                                                                                                                                                                                                              |
| `pool.friend_added`   | a friend entered the pool, and `reason` says by which route (`pair`, `contact-card`)                                                                                                                                                                                                                                                      |
| `node.create`         | a JS context asked for a node — `mode` (interactive/headless), `claimed_runtime`, `adopts`; pair with the native `node.construct` ordinal below                                                                                                                                                                                           |
| `pool.friend_removed` | a friend left it — `manual` (the map's remove) vs `reveal-reject` (the button beside ACKNOWLEDGE), which is the distinction that cost a day                                                                                                                                                                                               |
| `bump.stage`          | every Bump stage change: `bump.from` / `bump.to` / `bump.reason`, one `bump.window` id per window, `bump.since_arm_ms`. A move to `idle` says who closed the window (`left-screen`, `not-live`, `background-grace`, `expired`, `sas-gate`, `paired`, …); a search's outcome rides `bump.resolve_status` / `bump.peer_count` / `bump.rssi` |
| `pair.cancel`         | this phone ended a session, and `reason` says why (`user`, `left-screen`, `left-screen-during-handshake`, `invite-withdrawn`, `reveal-reject`). The other phone reads the wire Reject as "they declined", so this is the only place the why exists                                                                                        |

### The handshake itself

Added 2026-09-17, after a night in which two pairings failed in two different ways and neither left
a single queryable number behind. The native core's timings existed — `connect_ms`, `exchange_ms`,
`ticket_ms` — as `tracing::info!` **events**, and Loki's OTLP ingest keeps the message and drops the
fields. So "how long did the dial take, and which half was slow" had no answer at all. These are
spans now, which also means the collector's `spanmetrics` connector counts them per device for free.

| Span                       | Says                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bump.resolve`             | one phone's Bump search — `outcome` (`resolved` \| `noPeers` \| `ambiguous` \| `probeFailed` \| `unavailable`), `peer_count`, `rssi`, `ms`, `linked_peers` (BLE peers the transport held a link to when it ended) and `pairing_holds_ble`. What the scan itself saw: `heard` (every advertisement, iroh or not), `iroh_devices`, `candidate_rssi` (strongest first), `candidate_state` (the same phones in the same order: `open` \| `closed` \| `unsaid`, an older build, each with `+friend` if they are one; only what is not `closed` can be chosen, and `peer_count` counts what was left to choose from), `scan_ms`, `scan_started`, then `resolved_via` (`known` from the transport, or `probe`) and `probes`. `heard=0` is a radio that heard nothing at all; `heard>0, iroh_devices=0` is one that heard phones and none advertising us; `noPeers` with `iroh_devices>0` heard only phones that were not pairing. A `noPeers` on one phone beside a `resolved` on the other is a normal Bump: only one side has to find the other |
| `ble.probe`                | one GATT identity probe under a search — `device`, `attempt`, `rssi`, `outcome`, `error`, and the time at each step: `connect_ms`, `discover_ms`, `read_ms`, `disconnect_ms`, `rediscover_ms` (cumulative), `rediscovered` (whether the peer advertised again within 2 s), `read_ok` and `disconnected`. A probe that read the identity succeeds whether or not the disconnect or the rediscovery was seen. The last time present is how far it got                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ble.connect`              | one central connect the transport made — `device`, `attempt`, `outcome`, `error`, `ms`, and cumulative `connect_ms`, `discover_ms`, `subscribe_ms`. No `ble.connect` while a dial times out means the transport never tried; a pipe it opens afterwards should say `role=Central`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ble.pipe`                 | one BLE pipe, at its end — `role`, `initial_path` (always `Gatt`), `l2cap_after_ms` (absent: it never left GATT), `gatt_at_end` / `l2cap_at_end`, `datagrams_out`, `bytes_out`, `gatt_fragments_in`, `retransmits` / `truncations` (transport-wide deltas over the pipe's life), per path and direction `gatt_in` / `gatt_out` / `l2cap_in` / `l2cap_out` datagrams with `*_last_in_ms` / `*_last_out_ms` (ms since open, 0 = never; an `l2cap_last_in_ms` far behind `ms` while `l2cap_out` climbs is a channel delivering one way) and `end` (`outbound-closed`, `inbound-closed`, `both-paths-dead`)                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pair.initiate` (JS)       | the native call that "REACHING THEM" is waiting on — `method`, `ms`, and `outcome`: `started` \| `timeout` \| `failed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pair.handshake`           | one initiator-side run to the SAS gate — `round` (`hello` \| `reveal`) says which leg it died on, `outcome` is `verifying` or `failed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pair.dial`                | one round trip, split: `connect_ms` (paths, hole punching, relay) vs `exchange_ms` (**the peer's own reply**). `outcome` names which budget was blown: `connect_timeout` \| `exchange_timeout`; `refused` means the peer closed with a refusal code (Bump window shut, or the request turned down)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `pair.inbound`             | the same round trip from the answering side — `decision`, `ms`, `outcome`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `pair.build_msg`           | assembling one message: `ticket_ms` (waiting for a relay) vs `docs_ms` (reading our own profile/trail)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pair.endpoint_ticket`     | the relay wait specifically — `latched=true` means it was already online and cost nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `pair.accept`              | ACKNOWLEDGE's native half — `bilateral_before_dial` distinguishes "we completed the pair, then told them" from "their Accept rode our dial response"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `pair.finalize`            | the ratchet install + ticket imports — `ratchet=false` is a friend who will drop every publish with `no_session`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `pair.acknowledge` (JS)    | the human's last word: `accept`, `ms`. It exists because `pool.friend_added` only fires on SUCCESS, so a wedged acknowledge left no record of having been pressed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `pair.connect_friend` (JS) | what happens AFTER the friend is adopted — per-step `*_ms` / `*_failed` for subscribe, my_subscription, introduction, trail_sync                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `pair.fresh_fix` (JS)      | where the phone is now, sent after the introduction: `wait_ms` (GPS), `outcome` = `sent` \| `already-fresh` \| `no-fix` \| `sharing-off` \| `off-screen` \| `withdrawn` \| `not-ready` \| the gate's rejection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `pair.reintroduce` (JS)    | a read opened a new friend's first envelope and our introduction had gone out without them (`no_sending_chain`), so it was sent again. The native drain does the same without a span of its own: `session.recover{owed_introductions > 0}` followed by a second `publish.fix`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Two readings worth knowing:

- **A 40-second bump is usually not BLE.** `resolve_bump_peer` spends up to 12 s scanning by design;
  after that, `pair.build_msg`'s `ticket_ms` is the cost to watch. Four messages are built to reach
  the SAS gate (two per side) and each side's reply is built _inside_ the other's dial, so they
  serialize across both phones. That is what `pair.endpoint_ticket`'s `latched` exists to show.
- **A nearby `connect_timeout` with friend sync on the same link is the link being full.** A BLE
  pipe carries a few KB/s and every connection to that peer shares it. While a Bump window is open
  the transport keeps BLE for the pairing ALPN (Loki: `pairing: BLE reserved for pairing`,
  `BleDedupHook: holding a dial off BLE`), and releases it at the SAS gate or after 150 s. On
  2026-10-30, before that existed, 13 `/iroh-sync/1` connections and a gossip one crowded a Hello
  off the link for 37.7 s; Loki's `remote`/`alpn` labels on `Connection established.` show it.
- **`outcome=exchange_timeout` accuses the other phone, not the link.** We connected; they did not
  answer. Look for their `pair.inbound` — if it is missing, their handler never ran; if it is there
  with a large `ms`, look at their `pair.build_msg`.

The native core's own log lines, in Loki rather than Tempo (`{service_name="streetcryptid-core"} |~ "pair\."`):

| Log                   | Says                                                                                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pair.local_decision` | what this phone decided and whether the core accepted it — `accept` \| `reject` \| `fail` \| `noop` \| `contradiction`                                                         |
| `pair.peer_decision`  | a decision folded in off the wire, what it replaced, and the resulting phase. `effect=overrode-accept` is a pair being taken back apart by the network, which no human pressed |
| `pair.docs_timeout`   | a handshake docs read gave up inside `PAIR_DOCS_TIMEOUT`; the pair continued without that ticket                                                                               |
| `node.construct`      | a `LocationNode` was built, with `node.ordinal` — how many this PROCESS has built. **Above 1 is the alarm**                                                                    |
| `node.start`          | the endpoint came up, stamped with the same `node.ordinal`, plus `ble_attached` (fixed at construction and never changeable after)                                             |

### Who holds the node

Since the node host (`modules/iroh-location/rust/src/host.rs`) there is exactly one node per
process, and these spans say who holds it and why it changed. They replace every earlier way of
reading ownership off the log — `node.start.claim_refused`, `node.handover`, the background
runtime's claim backoff — none of which a host binary emits.

| Span                | Says                                                                                                                                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node.host.acquire` | a holder (`holder=app` / `background`) took a lease: `outcome` is `adopted` (nothing built), `built`, `replaced` (app only: the live node had another identity) or `no-identity`              |
| `node.host.release` | a lease returned: `outcome` is `still-held`, `shut-down`, `shutdown-failed`, `shutdown-timed-out`, `released` (no node left) or `not-held`; `waited_ms` is the shutdown's wait                |
| `node.host.restart` | a settings change rebuilt the node in place, keeping every lease; `shutdown` is how the old one went                                                                                          |
| `node.host.heal`    | an isolated phone with no app holding the node rebuilt it from the stored settings (`outcome` = `healed` / `declined` / `failed`) — see [below](#is-this-phone-reaching-anyone-nodeisolation) |

Every one carries `generation`, `app_leases` and `background` after the change. `device.health`
carries the same under `node.host.*`, plus counters since process start; `builds` outrunning
`shutdowns + restarts + replacements` means a node was left alive, and any `shutdown_timeouts` is
the one way two nodes can briefly coexist.

### Telling a rebuild from a clobber from a duplicate

Before the node host — still the right table for a phone on an older build:

Three different bugs look identical in the log — a node appearing with nothing explaining it. Read
them together:

| shutdown logged? | `node.ordinal` | `node.create` contexts | what it is                                                   |
| ---------------- | -------------- | ---------------------- | ------------------------------------------------------------ |
| yes              | climbs         | one                    | a deliberate `rebindNode` — check `node.rebind{trigger}`     |
| no               | climbs         | two                    | a second context built a node: clobber or duplicate          |
| no               | stays 1        | one                    | nothing was rebuilt; `start()` early-returned on a live node |

A **duplicate** is the bad one: two live endpoints answering for one identity, so a dial lands on
whichever the relay or BLE picked and a pairing session that exists on one node is unknown to the
other. `node.start`'s `ble_attached` is the companion fact — BLE attaches at construction and can
never be attached afterwards, which is why `ensureBleReady` responds to `bleAvailable()===false`
with a full rebuild, and why that is worth knowing before changing it.

**Both phones showing `rejected` is reachable without anyone rejecting anything.** A stance response
to our own dial carries the peer's decision, so an unreachable peer whose SAS window lapsed answers
`Reject` to the very Accept that was trying to complete the pair. `pair.peer_decision` is how that
is now told apart from a person declining.

## Follow-one-ping cookbook (TraceQL, in Grafana → Explore → Tempo)

Every hop of one envelope, on any device or the stash:

```traceql
{ span.sc.entry_hash = "ab12cd34ef" }
```

Was a quiet phone parked, or had it stopped running? (the question the map could not answer)

```
{ name = "publish.fix" && span.fix_state = 2 }
```

`fix_state = 2` is a phone that had settled and said so. Its `payload_ts` will be hours old and that
is correct — compare `published_delta_s` (how stale the POSITION was when sealed) against the gap to
the next `publish.fix` from the same author (how long the DEVICE was quiet). A parked phone with a
climbing `published_delta_s` and a steady contact cadence is healthy. A long gap with no `publish.fix`
of any state at either end is a phone that stopped.

Everything device A published in a window (get the author id from any of its spans):

```traceql
{ span.sc.author = "ab12cd34ef" }
```

All drops, anywhere, with reasons:

```traceql
{ span.sc.drop_reason != "" }
```

Wakes that published nothing (the classic "phone woke but the ping never left"):

```traceql
{ name = "outbox.drain" && span.published = 0 }
```

Phones the OS has stopped running the periodic refresh on. `bg.refresh` counts the runs we heard
about; `last_refresh_age_ms` is the durable stamp the phone carries locally, so it survives the
window where the refresh has stopped AND the phone cannot reach the collector — which is the same
window, more often than not. Six hours is ~24 missed runs at the requested 15-minute cadence:

```traceql
{ name = "bg.refresh" }
{ name = "device.health" && span.last_refresh_age_ms > 21600000 }
```

Both platforms throttle this task to nothing without ever reporting it as unavailable. On
2026-08-29 an iPhone read `refresh_registered: true` + `refresh_status: available` for thirty hours
with zero `bg.refresh` spans, while a Pixel's interval decayed 15 → 24 → 214 → 687 minutes as App
Standby demoted the WorkManager job. Neither is distinguishable from a healthy phone by any other
attribute the record carries.

`bg.refresh` is the retired JS refresh. On iOS the refresh is native now (`NativeRefreshTask`) and
reports each run as `location.runtime{event=refresh}`, with how late it came (`delay_ms`) and how
it ended; the durable side is `wake.refresh_*` on `device.health`:

```traceql
{ name = "location.runtime" && span.location.event = "refresh" }
{ name = "device.health" && span.wake.refresh_overdue_ms > 21600000 }
```

**Push wakes** (iPhone, on by default) run in the Location Push Service Extension, a separate
process, and are recorded three ways because that process can be ended at any line:

- `wake.extension`, one per push iOS delivered, from the extension: `wake.outcome` (the
  publish's, or `disabled`, `locked` = before the first unlock, `no_identity`, `no_container`,
  `low_battery`, `deadline`, `terminated`), `wake.fix` (`fresh` / `stale` / `timeout` / `error` /
  `denied` / `skipped`) with `wake.fix_wait_ms` and `wake.fix_accuracy_m`,
  `wake.authorization`, `wake.wall_ms`, `wake.cpu_ms`, `memory.footprint_bytes` /
  `_peak_bytes` / `available_bytes` (the extension's limit is small and undocumented: watch
  `available_bytes`, and the peak against `wakes_in_process`: iOS reuses the process, so what a
  wake leaves behind adds up), `wake.low_power`, `wake.wakes_in_process`, `wake.since_last_wake_s`,
  `wake.unfinished_before`, `wake.build`.
- `wake.push`, from the core, with `sc.author` / `sc.seq` so it joins the stash's
  `stash.entry.received` and a friend's read. `wake.path = drain` is the app's own drain run by
  the extension over the shared state (`wake_drain.rs`): its `wake.outcome` is `published` /
  `unsent` / `nothing_due` (the slot was already covered) / `all_lapsed` / `no_position` /
  `suspended` (critical battery) / `not_ready` (`wake.error` names what the state directory
  lacks; the wake then spends a kit ticket if there is one) / `failed`, and under it are the
  app's own `engine.ingest` or `engine.heartbeat` and one `publish.fix` per envelope, which
  carries `sc.entry_hash`. Without `wake.path` it is a kit ticket (`wake_publish.rs`), with
  `sc.entry_hash` on the span itself:
  `wake.outcome` (`published` / `unsent` / `stale_kit` / `no_kit` / `kit_expired` /
  `kit_used_up` / `all_lapsed` / `kit_unreadable` / `no_position` / `seal_failed`),
  `wake.tickets_left`, `wake.kit_age_ms` (how long the app has been silent),
  `wake.fresh_fix`, `wake.fix_state`, `wake.iroh` (`pushed` / `none` = the trail has no carrier /
  `skipped` = no time left / `bind_failed` / `failed`) with `wake.iroh_peers`, `_finished`
  (reconciled) and `_fetched` (collected the bytes; `published` needs at least one), both
  counting peers, not exchanges,
  `wake.iroh_ms`, `wake.budget_ms`, `wake.total_ms`. Children: `wake.bind`, `trail.push` (with
  its `trail.push.peer` per carrier, which says who answered), `wake.fetch_wait` (`peers` =
  carriers that reconciled; it ends when each has the bytes, or 1 s after the last transfer
  once one has, and a duration at the full 5 s is nobody collecting). Every wake
  goes over iroh; there is no HTTP call to the stash.
- `widget.receive`, from the core (`widget_receive.rs`), one per widget refresh: `widget.pull`,
  `widget.outcome` (`read` / `pulled` / `not_ready`), `widget.friends`, `widget.namespaces`
  and `widget.answered`, `widget.opened`, `widget.total_ms`, with `peek.pull` under it. The
  widget extension does not configure the exporter yet, so on a phone this is only the
  `[sc-widget]` line in the device log.
- `widget.scene`, beside it (`widget_scene.rs`): `widget.asks`, `widget.friends`,
  `widget.maps` drawn, `widget.streets` (how many had tiles under them),
  `widget.bundles_dropped` (tile bundles deleted because no position in hand needed them)
  and `widget.total_ms`. No attribute carries a coordinate or a place name.
- `wake.widget_*` on the app's next `device.health`, durable counters the iOS widget extension
  keeps in the App Group (`WidgetLedger`), because the widget ships no spans and a pass iOS kills
  writes no log line: `widget_begun`, `widget_ended`, `widget_died` (began in a process that is
  gone and never ended, counted by the next pass) split into `widget_died_core` (in the receive
  or the tiles) and `widget_died_draw` (drawing maps), `widget_died_footprint_max` (bytes, the
  footprint a pass that died drawing had when the core answered), `widget_footprint_peak_max`
  and `widget_last_footprint_peak` (bytes; the limit is about 30 MB), `widget_maps_drawn` /
  `_failed`, `widget_not_ready`, where a pass's time went (`widget_pull_ms_total` / `_max`,
  `widget_tiles_ms_total` / `_max`, `widget_draw_ms_total`), `widget_core_peak_max` (bytes, the
  peak when the core answered: against `widget_footprint_peak_max` it says whether the pull
  or the drawing is the high point), `widget_namespaces` and `widget_answered` (friends'
  trails asked for and answered, summed over passes: far apart means the pull is not
  reaching friends), `widget_wall_ms_total` / `_max`, `widget_open` (passes open
  now; above zero with an old `widget_last_age_ms` is a death not counted yet) and
  `widget_last_outcome`. A death is memory or WidgetKit's time limit; a peak near the limit
  says which. Android's widget runs in the app's process and is covered by `process.memory`.
- `wake.ext_*` on the app's next `device.health`, durable counters the extension keeps in the App
  Group: `ext_begun`, `ext_ended`, `ext_died` (began and never recorded an ending), one counter
  per outcome, `ext_fix_fresh`, `ext_iroh_finished`, `ext_iroh_fetched`, `ext_wall_ms_total` /
  `_max`, `ext_footprint_peak_max`, and the last wake's `ext_last_outcome` / `_iroh` /
  `_error` / `_tickets_left` / `_kit_age_ms` / `ext_last_age_ms`.

Whether a phone can be woken at all is the app's to say, on `device.health`: `wake.push_enabled`,
`wake.push_token_age_ms`, `wake.push_registration_error` (`not_always`, or the error iOS gave: a
missing entitlement shows here), `wake.push_upload_failed`, `wake.state_root` (where the node's state is: `group`, `group:moved` on the launch that moved it, `group:new`, or `legacy:<why>` when it stayed in Application Support: `no-group`, `move-failed`, `both-exist`), `wake.kit_on_disk`, `wake.kit_minted`,
`wake.kit_hold_expired` (iOS's allowance ran out under a mint; should stay 0), `wake.kit_minted_age_ms`, `wake.kit_recipients`, `wake.kit_mint_error`,
`wake.identity_share_status` (0, or the Keychain's error; -34018 is a build without the App
Group), `wake.ext_available`. The app also emits `wake_kit.mint` per kit.

The silent push, which runs the app itself a few times a day (`SilentWake.swift`), is counted
beside them: `wake.silent_received`, `_completed`, `_deadline` (our own 25 s bound), `_skipped`,
`_fix` (found a fresh position), `wake.silent_last_age_ms`, `wake.silent_token_age_ms`,
`wake.silent_upload_failed` and `wake.silent_registration_error`. Each one is also a
`location.runtime{event=push}` at its end, and what it published is an ordinary `engine.heartbeat`
/ `trail.push`, not a `wake.push`.

The extension's spans go to its own spool in the App Group and are sent at the end of the wake
(2.5 s at most) or by a later wake. They carry the app's telemetry id.

```traceql
{ name = "wake.extension" }
{ name = "wake.push" && span.wake.outcome != "published" }
{ name = "device.health" && span.wake.push_enabled = true && span.wake.ext_last_age_ms > 21600000 }
{ name = "device.health" && span.wake.ext_died > 0 }
{ name = "location.runtime" && span.location.event = "push" }
{ name = "device.health" && span.wake.silent_token_age_ms > 0 && span.wake.silent_last_age_ms > 86400000 }
```

The service itself sends no telemetry about phones, on purpose; its logs count sends per round.

Pushes that never completed a reconciliation with the stash — the fixes are written locally but
stranded (`finished=false` means no `SyncFinished` before the deadline: unreachable stash, no
network, or the wake ended too early):

```traceql
{ name = "trail.push" && span.finished = false }
{ name = "trail.push" && span.entries_sent > 0 }
```

A push longer than its 30 s budget spent the difference outside `trail.push.wait`; the sibling
phase spans say where. `trail.push.wait{ended}` is `all-reported` (every dialled peer answered),
`settled` (a durable carrier — the stash or one of our repeaters, `trail.push{push.settled_by}` —
finished at `settled_ms` and the rest had `PUSH_GRACE_AFTER_SETTLE` more),
`held` (when the grace ran out, the friends that looked awake — an open iroh path, or a `NeighborUp`
on the namespace — were waited for until the original deadline and all answered; `held` /
`held_finished` count them),
`deadline` (someone stayed silent and the stash never answered), `stream-ended` or `stream-error`:

```traceql
{ name = "trail.push" && duration > 35s } >> { name =~ "trail.push.(live|open|start_sync|wait|roles|report)" }
{ name = "trail.push.wait" } | select(span.ended, span.pending)
```

### What the wire said about a friend (`fix_state`, `engine.stamp`)

"Out of contact" on a friend's map is `presence.ts` reading the newest envelope: `parked` holds for
24 h, `live`/`no-fix` lapse after 2 h. So the question is always what the LAST envelope before a
silence was sealed as. `publish.fix` carries `fix_state` (1 live, 2 parked, 3 no-fix) and
`published_delta_s` on the sender, `fix.received.app` the same two on the reader, joined on
`sc.seq`. `engine.stamp` says how the stamp was reached — the caller's `motion` claim, and the stamp
before and after — and is emitted at the decision, before the push, because a process suspended
inside a push loses the `engine.*` span that would have followed it (2026-11-18: an arrival that
sealed and pushed left none).

```traceql
{ name = "publish.fix" && span.sc.author = "cc1d2f7ebd" } | select(span.sc.seq, span.fix_state, span.published_delta_s)
{ name = "engine.stamp" && span.fix_state_before = 2 && span.fix_state != 2 } | select(span.call, span.motion)
{ name = "fix.received.app" && span.sc.author = "cc1d2f7ebd" } | select(span.sc.seq, span.fix_state)
```

### A push inside an iOS background wake (`push.budget_ms`, `trail.push.deferred`)

The 30 s deadline is a monotonic clock, and a monotonic clock does not advance while the process is
suspended. On iOS a native publish used to run as a bare `Task` after the Core Location callback
returned, with no background-task assertion, so iOS suspended it wherever it was: over 2026-11-08..11
`trail.push.wait` read p50 47 s and up to 1507 s on iPhones, and on 2026-11-11 a `CLVisit` arrival's
parked declaration on `e485af31aa` was never sealed at all. Since then every native publish runs
under a `PublishAssertion` (`ios/PublishAssertion.swift`) taken in the callback itself, and its drain
is budgeted (`ingest_fix_within` / `heartbeat_fix_within`): the seal always runs, and the push gets
what is left of `backgroundTimeRemaining` less 5 s (`push.budget_ms` on `trail.push`; 30 000 is the
ordinary unbudgeted case). With under 2 s left the push is not started and `trail.push.deferred`
says so; `engine.ingest` / `engine.heartbeat` carry `push_deferred`, and the runtime asks for a
`NativeRefreshTask` wake if none is pending, because a phone that has just parked will not move to
give Core Location a reason to wake it.

On a fixed build, a `trail.push.wait` far past its `budget_ms` on an iPhone is the assertion not
holding, not slow peers:

```traceql
{ name = "trail.push" && resource.os.type = "ios" && duration > 35s } | select(span.push.budget_ms, span.finished, span.peers_silent)
{ name = "trail.push.deferred" } | select(resource.service.instance.id, span.push.budget_ms)
{ name = "location.runtime" && span.location.event = "publish_assertion" } | select(span.location.reason, span.location.detail)
```

**`stash.grant`** (`streetcryptid-core`, Rust) — the node registering our own trail and
profile namespaces with the stash, while it carries us (`POST /v1/namespaces`, read ticket only).
`namespaces` is therefore 2; more is a build from before 2026-12, which registered every friend's
too, and a phone that has turned carrying off emits no grant at all. The stash keeps that list in
memory and forgets it on restart, after which every sync with it ends `NotFound` and every content
upload reports `untracked` until something registers again. Until 2026-10-06 only JS did, and only
on a foreground launch (`syncStashGrants`), so a phone driven by the native runtime stayed dark
after a stash restart. `reason` says what triggered it: `start` (every node start, app or
background), `delivery-config` (the stash opt-in changed, or a floored re-grant on the app's
launch-time write), `untracked` (the upload saw a stash that has
forgotten us; floored at 10 min), `push_refused` (the stash refused a publish's iroh push: waited
for, at most 5 s, and the stash pushed to again), `app` (JS asked). `registered`/`failed` count namespaces.
A publish goes to the stash over iroh only. A stash restart met by a publish reads
`trail.push.peer{peer.role="stash", peer.outcome="failed"}`, then `stash.regrant_push` with
`stash.grant{reason="push_refused"}` and a second `trail.push` under it. Its `regrant.outcome`
is `pushed`, or why not: `grant_failed` (the stash was unreachable, not forgetful), `grant_slow`,
`no_time`, `refused_again`, `push_failed`. Anything but `pushed` is an envelope the stash does not
have yet (2026-12-13: the iroh push raced the grant). The phone emits no `stash.batch` any more: it
never calls the stash's batch endpoint.

```traceql
{ name = "stash.grant" && span.failed > 0 }
{ name = "stash.grant" && span.reason = "untracked" }
{ name = "stash.regrant_push" && span.regrant.outcome != "pushed" }
```

**Is someone who turned carrying off still on the stash?** `trail.push` carries `stash.use`
(`carry` | `read` | `off`), the author's own setting, and `fix.provenance` says who delivered each
fix. `scripts/telemetry/stash_reach.py [hours]` joins them: for opted-out authors, the stash's share
of arrivals (which should be 0 once every friend has updated and the stash has restarted), and the
gap between arrivals per friend, with and without the stash. `--json` saves a run and `--compare`
prints it beside a new one.

A stash restart is visible from the stash's own log (`stash up`), and should be followed within a
few minutes by a `stash.grant{reason="untracked"}` or `{reason="start"}` from every active phone.

**`sc.envelope`** on `docs.write` is the sealed envelope's version: `4` while a
leader's unanswered restart header rides along (FORWARD-SECRECY.md §4.7), `3` otherwise. It was a
constant `3` until 2026-10-06, so a restart could not be seen leaving the phone.

Stash-side arrivals for one namespace:

```traceql
{ name = "stash.entry.received" && span.sc.namespace = "0f1e2d3c4b" }
```

Entries that reached the replica but could not be opened (no wrap for us, a ratchet miss, a
payload that would not decode) are logged by the replica read, not spanned — one per slot per
read, so a span would repeat for as long as the slot stays put:

```logql
{service_name="streetcryptid-core"} |= "ratcheted envelope not opened"
```

Arms that left no tripwire. On iOS the fence is the only mechanism that can bring a _terminated_
app back, so an arm that quietly did not happen is indistinguishable — from every other signal the
device emits — from a phone whose owner has not moved. `task-undefined` is the one to watch: the
geofence registers, the OS has no handler to deliver to, and the call site cannot tell:

```traceql
{ name = "revive.arm" && span.armed = false }
{ name = "revive.arm" && span.outcome = "task-undefined" }
```

**Does docs live sync actually deliver phone-to-phone?** With two devices in the foreground, both
sharing, a fix should reach the watcher through the docs live engine (or the author's own push)
rather than waiting for a stash reconciliation. Compare the author's `publish.fix` count against
the watcher's receive contacts from that author:

```traceql
{ name = "publish.fix" && resource.service.instance.id = "6942d8b97f" }
{ name = "peer.contact" && span.contact.dir = "recv" && span.sc.peer = "6942d8b97f" && span.contact.from_author = true }
```

If contacts badly trail publishes, fixes are arriving at stash-sync granularity and the live
engine is not doing its job.

**Who is actually carrying whose fixes.** `transport_peer` on `fix.received.app` (and `sc.peer` on
the receive-side `peer.contact`) is the short id of the peer that delivered the slot, which is only
sometimes the author. It answers "is this pool relaying at all, or is every device talking to
exactly one peer" — and, when a phone's own pushes are landing nowhere, whether its fixes are still
reaching people second-hand:

```traceql
{ name = "fix.received.app" && span.transport_peer != "" && span.transport_peer != span.sc.author }
{ name = "peer.contact" && span.contact.dir = "recv" && span.contact.from_author = false }
```

Logs (Grafana → Explore → Loki). iroh's relay / net_report / magicsock diagnostics from the
phones land here — this is the network-state view when sync dies after a wifi↔cellular roam:

```logql
{service_name="streetcryptid-core"} |= "net_report"
{service_name="streetcryptid-core"} |= "network_change"
{service_name="trail-stash"}
{service_name="streetcryptid-app"} |= "outbox"
{service_name=~"streetcryptid-(app|core)"} |= "ratchet response received"
{service_name="streetcryptid-core"} |= "ratchet send position persisted"
{service_name="streetcryptid-core"} |= "ratchet receive position persisted"
```

From any span, "Logs for this span" (trace→logs) jumps to that instance's logs around the span.

## Did the phones actually talk? (`peer.contact`)

Every span above answers "did the ENVELOPE move?". None of them answered "did the two PHONES talk?",
and for background delivery that is the real question: a friend's dot can update because the stash
relayed it hours later, because a third friend reconciled it on, or because both phones were awake
and connected at the same moment and handed it over themselves. Those three look identical on the
map and in `fix.received.app`.

`peer.contact` (`streetcryptid-core`, Rust — so it fires on JS-free wakes too) is emitted once per
exchange with a specific peer, at the two places a peer is named while data crosses:

| `contact.dir` | Fires when                                                                                                                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `send`        | a `trail.push` peer **finished** reconciling (the same peer as its `trail.push.peer{peer.outcome=finished}`)                                                                                                       |
| `recv`        | a peer **delivered** friend entries into our replica — the replica watch, which sees the author's push, the live engine's broadcast and our own pull alike, so each delivery is counted once; `entries` = how many |

Until 2026-11 there was also a `contact.lane` dimension (`gossip` / `docs`), from the separate gossip
location lane the docs-only transport removed; series before that date carry it.

Attributes, all spanmetrics dimensions (so they keep for 90 days, not 7):

- `contact.role` — `friend` | `stash` | `repeater` | `other`. Friends come from the native
  recipient store (sharing + watching); the stash is the first delivery ticket when the stash is
  opted into; a repeater is any machine in a roster this phone knows (`repeaters.bin`, including
  rosters learned from friends' cards). A friend is checked first, then the stash, so neither can
  be filed as anything else.
- `contact.from_author` (receive only) — the peer handed over **its own** envelope. `friend` +
  `from_author=true` is the strongest statement there is: the author's phone was on the other end.
- `contact.path` — `ble` | `lan` | `direct` | `relay` | `unknown`, the closest open path to that
  peer at the moment of the contact — the path that WAS open, not one the bytes provably took.
- `sc.peer` — the other device's short endpoint id, the same 10-hex form as `service.instance.id`,
  so `service_instance_id` x `sc_peer` is a device pair.

`trail.push` carries `peers_finished` / `peers_failed` / `peers_silent`, and `trail.sync` carries
`sync.peers_delivered`, so a single trace shows how many of its peers a wake actually reached.

**What it does not claim.** A pull from a peer that had nothing new is not a contact — it is
indistinguishable here from one that never answered, and counting it would make the tile lie. A
push to a peer that never reported is not a contact either (`trail.push.peer{peer.outcome=silent}`). Contacts are counted from each side independently, so a healthy pair shows a `send` on one
phone and a `recv` on the other; seeing only one half is itself a finding.

The **phone-to-phone contact** row of the device-health dashboard reads these. Native spans carry no
`device.id`, so the `device` filter does not apply there.

```promql
# Contacts per hour between each device pair (friend phones only).
sum by (service_instance_id, sc_peer) (
  rate(traces_span_metrics_calls_total{span_name="peer.contact", contact_role="friend"}[1h])) * 3600

# How friends' fixes reach us: the author directly, another friend, or the stash.
sum by (contact_role, contact_from_author) (
  rate(traces_span_metrics_calls_total{span_name="peer.contact", contact_dir="recv"}[1h])) * 3600
```

**Production had none of these dimensions until 2026-11-08.** buttercup's
`helmrelease-public.yaml` carried only the first six, so every panel above read empty there while
working against this file's dev collector. Keep the two lists in step.

## Where did this fix come from? (`fix.provenance`)

`peer.contact` counts exchanges per peer. `fix.provenance` (Rust, `contact.rs`) counts **fixes**:
one span for every friend's fix that reached this phone, at the moment it arrived, saying who
handed it over. It fires from the replica watch beside the receive-side `peer.contact` (one per
author a peer delivered), whichever pass carried it — a live broadcast, a pull, or a sync a peer
opened to us — so JS-free background pulls are counted too, and none twice.

| attribute                   | values                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------- |
| `fix.source`                | `author` (their own phone), `friend` (another friend relayed it), `stash`, `repeater`, `other` |
| `fix.path`                  | `ble` \| `lan` \| `direct` \| `relay` \| `unknown`, as on `peer.contact`                       |
| `fix.repeater_owner`        | short id of the roster owner, when `fix.source = repeater` (span attribute, not a metric)      |
| `sc.author` / `sc.via_peer` | whose fix, and who handed it over                                                              |

`fix.source` and `fix.path` are spanmetrics dimensions. A slot that was already in the
replica produces nothing: this is delivery, never presence.

```promql
# Where this phone's friends' fixes come from, per hour.
sum by (fix_source) (
  rate(traces_span_metrics_calls_total{span_name="fix.provenance"}[1h])) * 3600
```

```traceql
# Fixes a repeater delivered, and whose repeater it was.
{ name = "fix.provenance" && span.fix.source = "repeater" } | select(span.fix.repeater_owner, span.sc.author)
```

**Repeaters from the phone's side** (`docs/social/REPEATERS.md` §4.4, §5). `repeater.grant`
(Rust, every start) carries `delivered` (repeaters that took a roster op they were owed),
`refreshed` (rosters fetched), `granted` and `failed`. `repeater.receipt` follows a push that
reached repeaters alone (no stash, no awake friend): it asks them `Have` for up to 8 s, and
`confirmed=true` with `sc.peer` is the only evidence such a phone has that a fix landed anywhere;
it is what turns the flush into `Pushed` rather than `Scheduled`. `device.health` reports
`repeaters.enrolled` (rosters carrying this phone), `repeaters.carriers` (machines across them)
and `repeaters.last_contact_age_ms`, which is per process and absent until a repeater answers
after a relaunch.

```traceql
# Phones relying on repeaters alone whose pushes no repeater confirmed.
{ name = "repeater.receipt" && span.confirmed = false } | select(span.carriers, span.sc.author)
```

```traceql
# Every direct handover between two phones (swap in real short ids).
{ name = "peer.contact" && resource.service.instance.id = "6942d8b97f" && span.sc.peer = "84f86b144a" }

# Pushes no peer finished: this drain reached only whoever was syncing live at that moment.
{ name = "trail.push" && span.peers_finished = 0 }
```

## Is Core Location delivering? (`location.runtime`)

On 2026-10-01 an iPhone drove home for 88 minutes and published nothing. Loki proved the process was
alive throughout (`net_report` every ~25 s), and not one `engine.*` span exists for the window, so
no location reached Rust. Whether Core Location had stopped delivering, the main thread had stopped
servicing it, or the deliveries arrived and the work they spawned never ran was unanswerable: the
Swift state machine logged to `NSLog`, and `device.health` is emitted by JS, which a
background-relaunched process never boots. That process ran nineteen hours with its motion state
invisible.

`location.runtime` (`streetcryptid-core`, so it ships from a JS-free process) is that state machine
reporting itself, from `LocationRuntimeReporter.swift` through `location_runtime.rs`:

| `location.event`                                                           | Fires                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pulse`                                                                    | every 5 min from a background timer while the process runs — NOT from the delivery path                                                                                                                                                                                                                                                                                                                                                                                                                |
| `main_stalled`                                                             | the pulse's main-thread probe went unanswered for 10 s (once per stall)                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `started`                                                                  | `start()` armed the runtime; `location.reason` is the wake reason                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `transition`                                                               | `moving` ⇄ `stopped`; `location.reason` is the stop evidence or the wake reason                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `visit` / `fence_exit`                                                     | a `CLVisit` (`arrival` / `departure`) or a stop-anchor exit. A visit's `location.detail` is what it did: `parked`, `pending`, `stale`, `already-parked`, `unparked`, `ignored`                                                                                                                                                                                                                                                                                                                         |
| `paused` / `resumed` / `location_error` / `fence_failed` / `authorization` | the Core Location callbacks that used to reach only `NSLog`                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `publish_assertion`                                                        | native publish work outlived its background-task assertion: `reason = expired` (iOS ran the expiration handler mid-seal or mid-push) or `stranded` (a later process found assertions an earlier one never ended — killed holding them). `location.detail` has the lane and `held_ms`. Also counted in `wake.publish_*`                                                                                                                                                                                 |
| `fence_rearm`                                                              | after a moving-fence crossing no fresh fix redrew the fence in time, so it was drawn from the best position at hand: `reason = deadline` (20 s) or `expired` (iOS ended the background time first). `location.detail` has `radius_m` and `fix_age_ms`. Rare; a steady stream of them is GPS that will not answer while driving                                                                                                                                                                         |
| `refresh`                                                                  | one native refresh run (`NativeRefreshTask`, a `BGProcessingTask`), at its end: `reason = completed`, `expired` or `skipped` (`why=unarmed` / `locked`); `location.detail` has `delay_ms` (how late against the `earliestBeginDate` it was submitted with) and `ran_ms`. `reason = submit_failed` with the `BGTaskScheduler` error `code` (1 unavailable, 2 too many pending, 3 not permitted) when iOS refused a request. A run the process did not survive emits nothing; `wake.refresh_*` counts it |
| `push`                                                                     | one silent push from the wake service (`SilentWake`), at its end: `reason = completed`, `deadline` (our own 25 s bound) or `skipped`; `location.detail` has `ran_ms`, the fetched position's `accuracy_m` (or `fix=none`), and `why` for a skip (`off` / `unarmed` / `active` / `busy`). A location push runs the extension instead and is `wake.extension`                                                                                                                                            |

Read a pulse like this:

- `location.deliveries = 0` with `location.main_latency_ms` small: Core Location delivered nothing.
  If `location.state = moving` and the phone was moving, that is the failure — the manager's
  programming is on the span (`desired_accuracy_m`, `distance_filter_m`).
- `main_stalled`: the main thread, where Core Location delivers, is wedged. Deliveries cannot
  arrive whatever the OS is doing.
- `work_started - work_finished` climbing across pulses (both are process totals): deliveries
  arrive and the publish work they spawn never runs or never returns.
- `location.redeliveries` close to `location.deliveries`: Core Location is handing back a position
  it already gave us. Those are no longer ingested (they went out `live` with a stale position on
  2026-10-02); a non-zero `fix_age_at_delivery_ms` on a fresh delivery says the same thing.
- `location.moving_fence` (iOS, every event): `armed` (centred on a fresh fix), `adopted` (taken
  back from an earlier process), `crossed` (the phone left it and nothing has redrawn it yet),
  `fallback` (redrawn without a fresh fix — see `fence_rearm`) or `none`.
  `location.moving_fence_age_ms` is how long it has been so and `location.moving_fence_radius_m`
  what it was registered with (150 m plus ten seconds of travel at the fix's speed, up to 1 km).
  **The last event before a silence is the one to read.** `moving` + `crossed` there is a process
  suspended outside the only fence that could wake it; until 2026-11-16 that was routine on a
  drive (a quarter of crossings came within a second of the fix that drew the fence), and it is
  what preceded seventeen hours of silence from `14befa639f` that day. A crossing now holds
  background time until the fence is redrawn, so `crossed` should never be the last word.

**A departure says how far the phone had gone** (2026-12-04). A `transition` into `moving`
carries the stop it left in `location.detail`: `stop_age_s` (how long the stop stood),
`stop_via`, and when a position showed the departure, `travelled_m`, `accuracy_m` and `fix_age_s`
measured against the stop's anchor. A `transition reason=departure_confirmed` adds
`since_report_s`, how long a coarse departure waited for a precise fix. Read `coarse_departure`
with them: it means the 100 m stop fence did not fire, and `travelled_m` is how far the phone got
before something else noticed. A few hundred metres is the fence being slow; kilometres, often
with `started bg=0` beside it, is a trip nothing saw until the app was opened.

```traceql
{ name = "location.runtime" && span.location.event = "transition" && span.location.reason = "coarse_departure" } | select(span.location.detail)
```

**After a reboot, read the `started` event's `location.detail`** (2026-11-18). iOS can relaunch the
app before the owner's first unlock, when `UserDefaults`, the stores and the telemetry spool are
all unreadable, so `ProtectedDataGate.swift` holds the launch until the unlock and the locked
process cannot report anything itself. The first `start()` afterwards does:
`bg=1 boot_age_s=5400 reboot=1 wait_ms=812000 via=location locked=launch:2,location:3`.

- `reboot=1 bg=1`: iOS brought the runtime back after a boot on its own. `wait_ms` / `via`
  (`unlock`, `location`, `refresh`, `scene`, `foreground`, `next_call`) say how long it waited and what ran it.
- `reboot=1 bg=0` and no `locked=`: nothing launched it between the boot and the owner opening the
  app, `boot_age_s` later. The phone had no way back by itself.
- `locked=` counts wakes that found the phone locked, kept in an unprotected file, so launches
  that died before the unlock are counted by the next one.
- `armed_mismatch=1`: `UserDefaults` said sharing was off while the unprotected marker said on, so
  something overwrote the intent.
- `launch=` (since 2026-12): what classified the launch. `scene:foreground` is a scene on its way to
  the screen (someone opened the app, `bg=0`); `scene:background` a connected scene that settled off
  screen, `no-scene` none within a second, `location` the launch key (all `bg=1`). **v4.16.0 and
  v4.17.x say `bg=0 launch=scene:unattached` for every launch**, because they judged the scene as it
  connected and UIKit reports `.unattached` there for a tap and a relaunch alike. Of 44 starts on
  two iPhones (2026-12-11..15), 38 were off screen and booted React in a pocket at 100-380 MB.
  `bg=0` with a `process.footprint{memory.trigger=started}` whose `memory.app_state` is
  `background` is that bug back. A JS-free `started` footprint is tens of MB.

On Android the same event's detail is `trigger=<boot|package-replaced|watchdog|app-or-redeliver>
boot_age_s=N`, so whether the boot receiver brought a phone back is visible too.

**Android emits it too, since 2026-10-13** (`LocationRuntimeReporter.kt`, `os.type = android`),
from the foreground service: `started` (`location.reason = service`) when the service is created,
`pulse` / `main_stalled` on the same five-minute timer with a main-looper probe (the platform
provider delivers there), and `authorization` (`denied`) when a provider refuses. Android has no
moving/stopped machine, so `location.state` is what the stationary ticker would conclude (`moving`
= a delivery inside the current slot), `desired_accuracy_m` is 0 and the fence fields are always
false. `location.node_owner = native` means no JS is wired: the app process is gone and the service
is carrying the phone alone. While moving, a pulse's `location.detail` is `interval_s=N`, the
sampling interval the phone's speed asked for (`MovingCadence.kt`: 60 walking, 5 in a car, 1 in a
plane; at most 5 while the app is on screen, where nothing is batched). Below 60, off screen, the
provider may batch up to a minute of positions, and `location.deliveries`
counts deliveries, not positions; the rest of each batch is in `own_log.visited_batch`.

It ships because the service now configures the exporter itself. Until then only JS did, so an
Android process the OS had restarted without React published and pulled in total silence: on
2026-10-12 a Pixel 10 was dark from 21:11 to 01:26 with its service working, and only the next
launch's `app.previous_run` showed the hole. `TelemetryConfigurator.kt` persists what JS last
configured (with the build that wrote it; another build's values are never applied) and the
service re-applies it on `onCreate`. So for an Android phone, pulses continuing with
`node_owner = native` while `device.health` stops is the app process dying, not the phone.

```traceql
# A phone's runtime over a gap (swap in its short id).
{ name = "location.runtime" && resource.service.instance.id = "84f86b144a" }

# Moving and deaf: pulses that saw no delivery at all.
{ name = "location.runtime" && span.location.event = "pulse" && span.location.state = "moving" && span.location.deliveries = 0 }

# Processes whose last word was a crossing with no fence redrawn (should be none since 2026-11-16).
{ name = "location.runtime" && span.location.state = "moving" && span.location.moving_fence = "crossed" }

# Android phones carried by the service alone (no JS wired).
{ name = "location.runtime" && resource.os.type = "android" && span.location.node_owner = "native" }
```

## Is this phone reaching anyone? (`node.isolation`)

A friend's dot can be stale because THIS phone cannot reach anyone, and nothing on the map says
so. On 2026-10-22 the field-soak iPhone SE showed a friend "parked here 12 hr" across the lake
from where she was: from 14:06 UTC every dial it made — the stash's included — went unanswered
(`trail.push.peer{peer.answered=false}` everywhere, `friend.pull` spending its whole budget with
`ns_deadline` on every namespace), while its relay connections stayed up and `net.*` said Wi-Fi
and internet were fine. The sender was publishing the whole time.

`modules/iroh-location/rust/src/isolation.rs` counts it. A pass is **silent** when nobody answered
and the stash was among the peers dialled (friends' phones are asleep most of the time; the stash
is not). A pull answered = a namespace reached `ContentReady` or closed; `ns_idle` alone is not an
answer. Any `peer.contact` is an answer.

| `node.isolation` `event` | Says                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `entered`                | 3+ consecutive silent passes spanning 10+ min (`silent_passes`, `silent_ms`, `source` = `pull` / `push`)                       |
| `network_change`         | the node called `Endpoint::network_change()` on itself — on entry, then every 30 min while it lasts                            |
| `rebuild`                | the node was rebuilt inside an episode (`trigger` = `heal`, native with no app; `restart`, the app's `rebindNode('isolated')`) |
| `recovered`              | someone answered: `isolated_ms`, the steps taken, `last_step` and `since_last_step_ms`                                         |
| `docs_dead`              | this node's iroh-docs engine is gone (`error`, `rebuild_due`, `since_rebuild_ms`); once per node, and a rebuild is due at once |

A rebuild is due 10 min after a network change that did not help, at most once an hour (any rebuild,
a settings change included, starts the cooldown). With no app holding the node the core heals it
itself (`node.host.heal`); a mounted app reads `isolationStatus().rebuildDue` on its heartbeat and
calls `rebindNode('isolated')`, because only it can rewire its subscriptions. `device.health`
carries the state as `isolation.*`.

**`docs_dead` is not isolation, and peers answering does not end it.** iroh-docs never restarts its
engine: once the live actor stops, its teardown shuts the replica store down too, and every docs
call on that node fails with `sending to iroh_docs actor failed` — no push, no pull, no profile
reseal — while everything else about the node looks fine. On 2026-11-15 one panicking accept task
(since patched, `third_party/iroh-docs`) did that to a Pixel 10 for 17 hours. The node now probes
its replica store on every drain and pull, and a dead engine makes a rebuild due at once, through
the same paths (`node.host.heal` with no app, `rebindNode('isolated')` with one), floored at 10 min
since the last rebuild so an engine that dies again cannot loop. `session.recover` reports
`error = docs engine gone` meanwhile.

```traceql
{ name = "node.isolation" && span.event = "docs_dead" } | select(resource.service.instance.id, span.error, span.rebuild_due)
```

**Read `recovered{last_step}` before tuning anything.** `none` means it came back on its own (as it
did twice on 2026-10-22), `network_change` / `rebuild` with a small `since_last_step_ms` means that
step is what fixed it. That is the evidence for whether the rebuild is worth what it costs.

```traceql
{ name = "node.isolation" } | select(resource.service.instance.id, span.event, span.isolated_ms, span.last_step, span.since_last_step_ms)
```

## Is the background pull safe? (`friend.pull`)

Until 2026-10-09 a pocketed iPhone whose app had been opened pulled friends on none of its wakes —
the location background mode keeps that process resident and every capture went through the JS
handoff, which never pulled — so a friend's dot was frozen until the app came back on screen
(4892 wakes, 0 pulls over six hours on one phone). The native runtime now pulls there too, and a
pull is the expensive half of a wake: up to 25 s waiting for a first event, which is the whole of
an iOS background window. `friend.pull` is how that cost stays visible.

Each pull runs under a background-task assertion with a deadline (`pull.budget_ms`, at most 20 s,
clamped to what `backgroundTimeRemaining` leaves after a 5 s margin) and is recorded by
`BackgroundLocationRuntime.pullFriendFixes` through `friend_pull.rs` (Android's
`NativeBackgroundRuntime` records the same span, without the allowance). The network side of the
same pass is its `trail.sync`, which now carries `sync.budget_ms`, `sync.entries` and how each
namespace's wait ended (`sync.ns_content_ready` / `_idle` / `_no_answer` / `_deadline` /
`_closed`), plus `sync.stranded` / `sync.stranded_fetched`: friend slots whose newest record had
no local bytes when the reconciliation finished, and how many of those the pass then fetched
(`TrailDocs::settle_stranded`). `sync.profile_stranded` / `sync.profile_stranded_fetched` count the
same for entries in friends' profile namespaces (`ProfileDocs::settle_stranded`); a stuck one logs
`fetched a stranded friend profile entry's bytes` (or `… still without bytes`) with `sc.namespace`
and `profile.key`. After two failures in a row a stranded entry backs off (15 min doubling to 6 h,
`retry_in_s` on the log line); `sync.stranded_deferred` / `sync.profile_stranded_deferred` count
the ones a pass skipped. A pull whose `trail.sync` runs to `sync.budget_ms` with `ns_content_ready`
equal to `namespaces` was waiting on stranded fetches, not on the sync. `sync.opened` is how many
friend envelopes the pass then opened (`receive_from_replica`): every pull receives, and the
positions are kept in the session store for whichever process draws them. A phone whose pulls
bring entries in (`sync.entries`) and open none is one whose sessions cannot read its friends.

**`sync.stranded` that stays above zero is a friend whose dot is frozen on this phone**, however
healthy the rest of the pass looks. A record and its bytes travel separately. The docs engine
tries the download once, against whichever peer handed the record over, and never retries. When
the bytes later reach that peer out-of-band (the stash's HTTP upload) no `ContentReady` follows.
The replica read skips a slot with no bytes without a span, so before 2026-11-12 this state was
invisible: one iPhone missed a friend for 31 h while the Pixel beside it read every envelope. Each
fetch logs `fetched a stranded friend slot's bytes` (or `… still without bytes`) with `sc.author`,
`sc.entry_hash` and `age_ms`, so a stuck author can be followed across pulls:

```
{ name = "trail.sync" && span.sync.stranded > 0 } | select(resource.service.instance.id, span.sync.stranded, span.sync.stranded_fetched)
```

| `pull.outcome` | Means                                                                                                                                    |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `completed`    | the pass returned; `pull.entries` says whether it was worth it                                                                           |
| `failed`       | the pass errored (every namespace failed, or the node was down); `pull.error`                                                            |
| `expired`      | iOS's expiration handler ran mid-pull: we were about to be suspended. Emitted from the handler, so it ships only if the exporter gets to |
| `stranded`     | the next pull found this one's in-flight mark: frozen or killed inside the pull. `pull.elapsed_ms` is the mark's age                     |

The span is recorded after the fact, so its Tempo duration is ~0 — read `pull.elapsed_ms`. Read it
like this:

- `pull.overrun_ms > 0`: the deadline timer could not fire, so the process was frozen inside the
  pull. One is a suspension; a pattern is the budget being wrong.
- `pull.bg_remaining_end_ms` small: the pull finished near the edge of the allowance. Absent means
  iOS reported no limit.
- `pull.ns_no_answer` equal to `pull.namespaces`: nobody answered for anything — the whole pass was
  spent on sleeping peers.
- `pull.cpu_ms` is process-wide CPU across the pull (all threads); `pull.cpu_ms_rust` the core's
  share. Waiting costs wall time, not CPU — a large CPU figure here is a real finding.

Every outcome is also a durable counter on the next `device.health` (`wake.pull_*`), because the two
that matter most — `expired` and `stranded` — are exactly the ones that may never ship as spans. A
mounted app is told after a pull that brought something (`onFriendsPulled`) and re-reads the
replica, recorded as `trail.refresh.native_pull` with `recovered`. A pull the app makes itself says
when the stash has answered, long before it ends; that read is `trail.refresh.stash`. The stash is
synced over iroh, first and alone, as `trail.sync.stash` under `trail.sync`, which carries
`sync.stash_first_ms` and `sync.stash_answered`.

```traceql
# One phone's pulls.
{ name = "friend.pull" && resource.service.instance.id = "84f86b144a" } | select(span.pull.outcome, span.pull.trigger, span.pull.elapsed_ms, span.pull.budget_ms, span.pull.entries)

# Pulls that ran into the OS: cut off, stranded, or frozen past their budget.
{ name = "friend.pull" && (span.pull.outcome =~ "expired|stranded" || span.pull.overrun_ms > 0) }
```

## Where is the memory going? (`process.memory`)

A Pixel 10 was killed by the low-memory killer at 3.5 GB on 2026-10-21, and nothing in the telemetry
said so. The platform runtime now samples its own process on the five-minute `location.runtime`
pulse (Android; iOS reports `process.footprint` instead, below; `process_memory.rs`, `ProcessMemorySampler.kt`). On the map-leak fix
the Pixel stayed under 1 GB for 36 h, but `memory.native_heap_bytes` still climbed ~5 MB/h in the
background. The fields below exist to say whose that growth is:

| Field                                                                                                    | Says                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory.native_heap_bytes`                                                                               | Bionic's whole malloc heap: Rust, Hermes, Skia, React Native                                                                                                                  |
| `memory.rust_live_bytes`                                                                                 | Rust's exact share (counting allocator, `alloc_stats.rs`). Climbing with the native heap: ours. Flat: someone else's                                                          |
| `memory.rust_allocs_total` / `memory.rust_allocated_total_bytes`                                         | cumulative. Climbing fast with `rust_live_bytes` flat is churn (CPU), not a leak                                                                                              |
| `memory.open_spans` / `memory.open_span_events`                                                          | spans that have not ended, and the events recorded on them. The exporter is handed at most 128 per span (`CapSpanEvents`), so past that this counts events, not buffered heap |
| `memory.heaviest_open_span`                                                                              | `name=events` of the open span holding the most (once past 256). A never-ending span collecting events is a heap that only grows                                              |
| `memory.native_heap_size_bytes` / `_free_bytes`                                                          | the heap's mapped size and free part. Free growing with size is fragmentation                                                                                                 |
| `memory.pss_bytes`, `graphics_bytes`, `code_bytes`, `stack_bytes`, `private_other_bytes`, `system_bytes` | `Debug.MemoryInfo` summary (PSS). Taken on the first sample and every sixth (30 min), because it walks every mapping. `graphics` is GPU/gralloc, where Skia's textures land   |
| `memory.rss_*`, `swap_bytes`, `java_heap_bytes`, `threads`, `fds`, `maps`                                | as before: RSS + swap is what the LMK weighs; climbing handles are a handle leak                                                                                              |

`rust_live_bytes` and the ledger fields come from Rust and are absent from a build without the
`otel` feature. So are `telemetry.backlog_batches` / `telemetry.backlog_bytes` (the core's unsent
OTLP batches right now) and `telemetry.spooled_total` / `replayed_total` / `dropped_total`; see
below.

### When `rust_live_bytes` climbs: a heap profile (`scripts/profile/android-heap.sh`)

These fields can say THAT Rust holds the memory, but not WHAT holds it. On 2026-11-21 the Pixel 10
(v4.5.0, 14 friends) had 1.73 GB of Rust live heap, 2.8 GB of native heap and 3.16 GB swapped
after 75 h. `rust_live_bytes` grew a steady ~20 MB/h (~4.5 MB/h on a Pixel 9 with fewer
friends). The phone lagged as a whole from zram thrash. Check `net.conns`' `conn.live` and
`runtime.tokio_tasks` first, because a connection or task leak shows up there. Then profile:

```sh
scripts/profile/android-heap.sh start 6 10      # attach heapprofd for 6 h, a dump every 10 min
scripts/profile/android-heap.sh status
scripts/profile/android-heap.sh pull            # once it ends (or after `stop`)
scripts/profile/android-heap.sh report --commit <app_commit>   # or --run <id>, --symbols <dir>
```

It needs the phone on adb and a developer-telemetry build: `withProfileable` makes those
profileable, which is what lets the adb shell attach to a release build. heapprofd samples the
allocations made after it attaches, together with their native stacks. `report` sums what is
still unfreed at the last dump by crate and by call site. Symbols come from the
`android-native-symbols` artifact of the CI run that built the APK: since 2026-11-21
`eas-build-pre-install.sh` builds the library with a GNU build id and its symbol table, ships a
stripped copy, and keeps the symbolized one. The report refuses symbols whose build id does not
match. A build from before then has no build id, so its frames cannot be named. Run it for hours:
at 20 MB/h, a short session finds churn, not the leak.

## Did this phone's telemetry arrive late? (`telemetry.recovered`)

The core's spans used to be exported once and dropped if the POST failed, so a phone with no route
to the collector lost every Rust span it recorded: on 2026-10-31 an iPhone took part in three Bump
pairings offline, its JS spans arrived later from the journal, and its `bump.resolve` / `pair.dial`
/ `pair.inbound` never did. The core now exports through its own spool (`telemetry_spool.rs`): a
batch that cannot be sent is written to the app's caches (`otel-spool/`, set by
`set_telemetry_spool_dir` from both platforms' `TelemetryConfigurator`) and sent oldest first once
the collector answers, with its ORIGINAL timestamps. Bounded at 8 MiB per signal and 3 days; a 4xx
that is not 408/429 drops the batch rather than blocking the queue.

Because replayed spans keep their timestamps, a filled-in gap looks like no gap at all. When a
backlog fully drains, the core emits `telemetry.recovered` (`signal`, `batches`, `oldest_age_ms`,
`spooled_total`, `dropped_total`): read it as "everything this device recorded since
`now - oldest_age_ms` arrived just now". `dropped_total` climbing means data was lost anyway (too old,
over the bound, or refused).

```traceql
# Which devices came back from an offline stretch, and how far back the backlog reached.
{ name = "telemetry.recovered" } | select(resource.service.instance.id, span.signal, span.batches, span.oldest_age_ms, span.dropped_total)
```

The first day of these fields found two things (2026-10-24). iroh's socket `actor` span lives as
long as the endpoint and every `iroh::socket` debug line lands on it, about 1,500 an hour, and
`tracing-opentelemetry` kept every one until the span closed — which it never does — although the
SDK keeps only 128 at export. `CapSpanEvents` now stops handing a span's events to the exporter at
128; Loki still gets them all through the log bridge. And until the first `configure`, the empty
OTLP reload slot switched every callsite in the process off (`telemetry::imp::idle_slot`), so a
span opened before then — iroh's endpoint and relay actors on a JS launch — was invisible for its
whole life, to the ledger and `RelayTap` too.

```traceql
# One phone's memory over time.
{ name = "process.memory" && resource.service.instance.id = "cd736d206b" } | select(span.memory.uptime_ms, span.memory.native_heap_bytes, span.memory.rust_live_bytes, span.memory.open_span_events, span.memory.heaviest_open_span, span.memory.graphics_bytes)
```

### iOS: `process.footprint`

iOS kills a backgrounded app by its **footprint** (`phys_footprint`) against a limit it lowers off
screen, and until 2026-12 nothing on an iPhone reported either. MetricKit only says, a day late, how
often it happened: 84f86b144a was killed in the background for memory pressure 7-11 times a day
from 2026-11-25 to 12-01 (`metric.bg_exit_memory_pressure`, peak 1.1-1.5 GB). On 2026-11-30 one of
those kills, never followed by a relaunch, left her parked dot at a place she had left for a day.
`process.memory` is at tracing's 32-field limit, so iOS reports on a span of its own
(`ProcessFootprintSampler.swift`, `record_process_footprint`):

| `memory.trigger`     | When                                                                 |
| -------------------- | -------------------------------------------------------------------- |
| `pulse`              | the five-minute `location.runtime` pulse, while sharing runs         |
| `started`            | the location runtime starting                                        |
| `background`         | the app going off screen                                             |
| `background_settled` | 15 s later, still off screen: what going off screen gave back        |
| `foreground`         | coming back                                                          |
| `memory_warning`     | `didReceiveMemoryWarning`, the last word a process killed for memory |

`memory.footprint_bytes` is the number jetsam uses; `memory.available_bytes`
(`os_proc_available_memory`) is how far it is from the limit, and `memory.limit_bytes` is their
sum. `memory.rust_live_bytes` is Rust's share of the footprint, `memory.app_state` UIKit's last
word, `memory.footprint_peak_bytes` the process's high-water mark. Read `background` against
`background_settled` to see what the app keeps once it is in a pocket, and a `memory_warning` with
no later span from that `sc.run_id` as the kill.

```traceql
# One iPhone's footprint, and how close it ran to the limit.
{ name = "process.footprint" && resource.service.instance.id = "84f86b144a" } | select(span.memory.trigger, span.memory.app_state, span.memory.footprint_bytes, span.memory.available_bytes, span.memory.rust_live_bytes)
```

**Is it running out of file handles?** iOS gives an app 256, sockets included, and until 2026-12-27
nothing counted them (see `rust/src/handles.rs`). The same span carries, for the life of the process:

| attribute           | what                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------ |
| `handles.open`      | open right now                                                                             |
| `handles.limit`     | the soft limit; 1024 once the core has raised it, 256 if it could not                      |
| `handles.peak`      | the most seen in use, sampled at every DNS lookup, so a launch spike between pulses shows  |
| `handles.refused`   | opens refused for want of one (ratchet sessions and DNS). Anything above 0 is the bug back |
| `dns.inflight_peak` | the most lookups that ran at once; 64 is the cap                                           |
| `dns.shared`        | callers answered by a lookup already in flight, each of which used to be a socket          |

```traceql
{ name = "process.footprint" && span.handles.refused > 0 } | select(resource.service.instance.id, span.memory.trigger, span.handles.open, span.handles.limit, span.handles.peak, span.dns.inflight_peak)
```

**What the footprint is made of.** On 2026-12-03 e19f0a9735 (iPhone 14 Pro, 4.13.0) went from 13 MB
to 0.9 GB within a minute of the map mounting, climbed to 1.14 GB off screen and was ended at
02:31, with Rust at 8 MB and `map.memory`'s caches plus the JS heap at ~160 MB. Nothing named the
rest. Each sample now breaks the footprint down:

| attribute                            | source                                                      | holds                                                          |
| ------------------------------------ | ----------------------------------------------------------- | -------------------------------------------------------------- |
| `memory.internal_bytes`              | `task_vm_info.internal`                                     | dirty anonymous memory: malloc, the Hermes heap, stacks        |
| `memory.compressed_bytes`            | `task_vm_info.compressed`                                   | pages the compressor holds (still in the footprint)            |
| `memory.graphics_bytes`              | `ledger_tag_graphics_footprint` (+ compressed)              | IOSurfaces and GPU memory tagged graphics: drawables, surfaces |
| `memory.purgeable_nonvolatile_bytes` | `ledger_purgeable_nonvolatile` (+ compressed)               | purgeable memory in use; untagged Metal textures land here     |
| `memory.media_bytes`                 | `ledger_tag_media_footprint` (+ compressed)                 | decoded images and video buffers                               |
| `memory.malloc_bytes`                | `malloc_zone_statistics(NULL).size_in_use`                  | every malloc zone (Rust, Skia CPU side, RN); not Hermes        |
| `memory.metal_allocated_bytes`       | `MTLDevice.currentAllocatedSize`, the system default device | Skia's GPU textures and buffers                                |
| `memory.system_free_bytes`           | `host_statistics64` free + speculative pages                | the WHOLE phone's free memory: how close jetsam is             |

`metal_allocated_bytes` is absent until the app has been active in that process, so a
background-only launch never creates a Metal device just to report one. Read them against each
other: `graphics + purgeable_nonvolatile` near `metal_allocated` and near the unexplained part is
Skia's GPU memory; `malloc` well above `rust_live_bytes` with `graphics` small is native heap (RN,
Skia's CPU side); `internal` minus `malloc` is mostly the Hermes heap (compare `map.memory`'s
`hermes.heap_bytes`). A `background_settled` sample whose `graphics` did not fall from `background`
is GPU memory the map kept off screen.

```traceql
# Where one iPhone's footprint went, sample by sample.
{ name = "process.footprint" && resource.service.instance.id = "e19f0a9735" } | select(span.memory.trigger, span.memory.app_state, span.memory.footprint_bytes, span.memory.graphics_bytes, span.memory.purgeable_nonvolatile_bytes, span.memory.metal_allocated_bytes, span.memory.malloc_bytes, span.memory.internal_bytes, span.memory.compressed_bytes, span.memory.rust_live_bytes)
```

### Whose memory it is: `map.memory`

Android's `process.memory` on cd736d206b (2026-11-29..12-01) says the footprint is the UI's, not
Rust's: the native heap levels off at ~470 MB once the map is up with Rust at ~30 MB of it, beside
~550 MB of graphics, while a process with no app mounted sits near 200 MB. `map.memory`
(`src/features/map/perf/map-memory-probe.ts`) names the owners, from JS, on both platforms, at the
same triggers as `process.footprint` (`pulse` here is five minutes while ON SCREEN only; off screen
nothing ticks but the one settle timer):

| attribute                                                                                  | what                                                              |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `map.mounted`                                                                              | cache reporters registered (0: no map mounted)                    |
| `map.tiles.entries` / `.capacity` / `.in_flight`                                           | decoded tiles in the memory LRU (`CachedGeometrySource`)          |
| `map.tiles.bytes`                                                                          | the buffers behind those tiles' typed arrays, each counted once   |
| `map.regions.cached` / `.retired` / `.images`                                              | region bitmaps cached, waiting to be released, and distinct alive |
| `map.regions.bytes`                                                                        | those bitmaps at RGBA (CPU copies; Skia's own caches are extra)   |
| `hermes.heap_bytes` / `.allocated_bytes` / `.malloc_estimate_bytes` / `.va_bytes` / `.gcs` | the JS heap, from `HermesInternal.getInstrumentedStats`           |
| `map.store.tiles` / `.bytes` / `.evicted`                                                  | tiles the Rust renderer holds (48 MiB budget), and dropped so far |
| `map.load.renders` / `.render_ms_sum` / `.render_ms_max`                                   | regions drawn; the max is since the last sample, the rest totals  |
| `map.load.cold` / `.partial` / `.failed`                                                   | cold regions drawn whole, pictures of a region still loading, and |
|                                                                                            | regions the renderer gave nothing back for                        |
| `map.load.redrawn`                                                                         | whole regions drawn again over the same ground at the same zoom   |
| `map.idle.windows` / `.cpu_ms` / `.wall_ms` / `.core_pct_max`                              | the process's CPU while the map sat still (below)                 |
| `cpu.process_ms`                                                                           | CPU the process has used since it started, every thread           |

Caches register while mounted (`registerMapMemory`) and are summed per owner. Read
`map.*.bytes + hermes.heap_bytes` against `process.footprint`'s `footprint_bytes` (iOS) or
`process.memory`'s native heap and graphics (Android) at the same trigger: what the map accounts for
is what freeing it on backgrounding would give back, and the rest is Skia's GPU resources, React
Native and Rust. Only in builds with `EXPO_PUBLIC_DEV_TELEMETRY=1`.

**The map is released off screen** (`src/features/map/perf/map-release.ts`): after 20 s in the
background, or at once on a memory warning there, the map unmounts and disposes its region bitmaps,
its tile cache and its Skia surface, and it remounts on the user when the app comes back. It exists
because on 2026-12-01..03 84f86b144a was killed for memory pressure 7-11 times a day at 0.5-1.1 GB,
with a memory warning arriving at 514 MB and ~2.8 GB of its own limit to spare: the phone was short,
and jetsam takes the largest background process first. `map.memory{memory.trigger=map_released}`
is sampled 5 s after the unmount (`map.mounted = 0`; the Hermes heap only shrinks at its next
collection), and `process.footprint{memory.trigger=released}` 25 s after leaving the screen says
what the process gave back. iOS holds the process awake under a background task until then
(`ProcessFootprintSampler`): a parked iPhone is otherwise suspended within seconds, and a suspended
process neither runs the release nor receives a memory warning.

**Then Skia's caches are purged** (`release-gpu-memory.ts`, 1.5 s after the release). Until then the
release gave back only what we owned: on 2026-12-15 84f86b144a's `released` sample was 1,054 MB
with 577 MB of it Metal, against 581 MB before. Skia keeps freed textures for reuse in one context
per thread (JS rasterizes, main draws), 256 MB each, and nothing trimmed them.
`Skia.purgeGpuResources()` is our patch to React Native Skia (iOS only), and logs
`[RNSkia] purged GPU cache (<js|main> thread): <before> -> <after> MB`. It works if
`memory.metal_allocated_bytes` on `released` is far below the same trip's `background`.
The same step collects the UI runtime's heap and then JS's. If `hermes.allocated_bytes` climbs from
one `background` sample to the next within one `sc.run_id`, unmounted maps are being retained again.

The part `map.memory` cannot see is in `process.footprint`'s breakdown (above). Whether the
release gave it back:

```traceql
{ name = "process.footprint" && resource.service.instance.id = "84f86b144a" && span.memory.trigger =~ "background|released" } | select(span.memory.trigger, span.memory.footprint_bytes, span.memory.graphics_bytes, span.memory.metal_allocated_bytes, span.memory.internal_bytes, span.memory.malloc_bytes, span.memory.system_free_bytes)
```

```traceql
# The map's caches and the JS heap at each transition, one phone.
{ name = "map.memory" && resource.service.instance.id = "84f86b144a" } | select(span.memory.trigger, span.map.tiles.entries, span.map.tiles.bytes, span.map.regions.images, span.map.regions.bytes, span.hermes.heap_bytes)
```

### Is the map warming the phone? (`map.idle.*`)

On 2026-12-30 two phones ran hot with the map open. `map.load.*` could say how much was drawn, and
nothing could say what the map cost when nobody touched it. It took a simulator and a profiler to find
that figures hidden at every street zoom animated for ever underneath it.

`map.idle.*` (`src/features/map/perf/idle-cost.ts`) measures it on the phone. Once the camera has been
still for 9 s with nothing loading, longer than any animation at street zoom is allowed to run, the
process's CPU clock is read twice, 10 s apart. A touch, a new region or leaving the screen in between
throws the window away. `cpu_ms / wall_ms` is the share of one core over every window since the map
mounted; `core_pct_max` is the worst window since the last sample. It is the whole process, so a sync
that lands in a window counts too: one high window is not a finding, a high ratio is.

On an iPhone simulator (Apple silicon) the ratio was 17% before the fix and 1 to 3% after. Take the
first readings from each phone as its own baseline. No `map.idle.*` windows on a phone that had the map
open for a while means its binary is older than `processCpuMs` (2026-12-31), or it was never left alone.

It is CPU only: an app cannot read what the GPU is doing. iOS's daily account has `metric.gpu_ms`
(`ios.metrics`), but it is not wall time (18,406 s for a day with 1,017 s on screen, on 2026-12-30), so
only compare it between days, per second of `metric.foreground_ms`.

```traceql
# What the map costs at rest, and how much it drew, per phone.
{ name = "map.memory" && span.map.idle.windows > 0 } | select(resource.service.instance.id, span.map.idle.core_pct_max, span.map.idle.cpu_ms, span.map.idle.wall_ms, span.map.load.renders, span.map.load.redrawn, span.map.load.render_ms_sum, span.cpu.process_ms)
```

The difference of `cpu.process_ms` between two samples with one `sc.run_id` is what the app used
between them, which is how to compare two builds over the same few minutes of use.

### How long ground takes to appear: `map.region`

Until 2026-12-30 nothing recorded this: when the Rust renderer shipped and Tokyo took a minute to
appear on two phones, the fleet could say how much memory the map held and nothing about how long
a region took to fetch, build or draw. `map.region` (`src/features/map/perf/map-load.ts`) is one
span per COLD region drawn whole, meaning its tiles were not all in memory, so the tile database
or the network was involved. Warm redraws and the partial pictures drawn while a region streams
are counted on `map.memory` (`map.load.*` above), never recorded one by one: there can be one a
second while a finger moves.

| attribute                       | what                                                                  |
| ------------------------------- | --------------------------------------------------------------------- |
| `map.zoom` / `map.tile_zoom`    | the camera zoom the region was built for, and its data zoom           |
| `map.tiles` / `map.mask_px`     | tiles in the region's rect, and mask pixels (what the renderer walks) |
| `map.source_ms`                 | tiles: database or network, and the decode                            |
| `map.cells_ms`                  | the exploration cell field                                            |
| `map.pack_ms` / `map.render_ms` | JS packing the job, and Rust drawing it (off the JS thread)           |
| `map.load_ms`                   | from the build starting to the picture being ready to show            |
| `map.relief` / `map.drawn`      | whether elevation was drawn, and whether the renderer answered        |
| `map.redraw`                    | the region just drawn, again (late relief, a retried tile): its       |
|                                 | `source_ms` repeats the first span's; leave these out of load times   |

`map.source_ms` is the network on a cold bundle and should be most of `map.load_ms`; a
`map.render_ms` in the seconds is the renderer. `map.load.failed` climbing is a binary older than
its bundle, or tiles evicted from the Rust store faster than they are restored (`map.store.evicted`).

```traceql
# The slowest cold regions on one phone, and where the time went.
{ name = "map.region" && resource.service.instance.id = "84f86b144a" && span.map.load_ms > 5000 } | select(span.map.zoom, span.map.tiles, span.map.source_ms, span.map.render_ms, span.map.load_ms, span.map.relief)
```

## Is the network healthy? (`net.health`)

From 2026-10-15 the same Pixel logged ~6,000 relay failures a day (`tls connection failed: received
fatal alert: InternalError`) and no record said which relay: the URL is a field on iroh's
`active-relay` span, and Loki drops fields. It was a retired relay that old tickets still named
(`relay::scrub_addr`, which fixed it fleet-wide). `net.health` (`net_health.rs`) makes the next one
a query: emitted on the same five-minute pulse (Android and iOS), it carries the counts since the
previous record.

| Field                                                                                                | Says                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `net.node`                                                                                           | `live`, `stopped`, `none`, or `busy` (the node lock was held at that instant; the pulse never waits on it)                                                       |
| `relay.home` / `relay.home_down` / `relay.home_last_error`                                           | each home relay as `host=up`/`host=down`, and the last error of the first one down                                                                               |
| `relay.errors` / `relay.error_classes` / `relay.error_sample`                                        | relay-actor warnings by host and class (`tls_alert:<alert>`, `tls_cert`, `dns`, `timeout`, `refused`, `lost`, …), plus one message                               |
| `relay.foreign_errors`                                                                               | the part of `relay.errors` against relays outside this node's relay map. Should be 0 since `scrub_addr`                                                          |
| `dns.ok` / `dns.failed` / `dns.failed_by_kind` / `dns.failure_sample`                                | system-resolver lookups; failures by record type and `relay`/`discovery`/`other`. A negative answer is not a failure                                             |
| `ep.*`                                                                                               | iroh's socket counters as deltas: conns opened/closed, holepunch attempts, direct/relay paths, home-relay changes, link changes, bytes by transport, net reports |
| `net.transport`, `net.validated`, `net.captive_portal`, `net.vpn`, `net.private_dns`, `net.has_ipv6` | Android's account of the default network. A failure class that follows `net.transport` or `net.private_dns` is the network, not the relay                        |

```traceql
# Which relays is a phone failing against, and on what network?
{ name = "net.health" && resource.service.instance.id = "cd736d206b" && span.relay.errors > 0 } | select(span.relay.error_classes, span.relay.home, span.net.transport, span.net.private_dns)

# Anyone still dialling a relay we don't run.
{ name = "net.health" && span.relay.foreign_errors > 0 } | select(resource.service.instance.id, span.relay.error_classes)
```

### Where the bytes go (`net.conns`, `conn.closed`)

On 2026-11-21 a Pixel 10 on v4.5.0 had used 34 GB of mobile upload in a week (Android netstats
for the app's uid). `ep.send_ip_bytes` showed about 47 MB going out on every friend pull, every
15 min parked and every 5 otherwise, with about 1 MB coming back. The stash's pod counters
(4 KB/s in, for the whole fleet) and every other phone's `ep.recv_*` ruled each of them out, so
nothing could say who received it. `conn_ledger.rs` is an iroh endpoint hook that counts every
dial and registers every connection. The same pulse then emits `net.conns` beside `net.health`,
which is at tracing's 32-field limit. It carries the window's QUIC bytes per (ALPN, remote,
direction), read from each connection's own `ConnectionStats`:

| Field                                              | Says                                                                                                                                                                                 |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `conn.top_tx`                                      | the ten heaviest rows: `alpn remote side tx= rx= hs= att=` (`side` is `out` when we dialled). The answer to "who got the 47 MB"                                                      |
| `conn.top_attempts`                                | the ten most-dialled `alpn remote=dials`. Dials that never complete a handshake cost radio and appear only here                                                                      |
| `conn.by_alpn`                                     | the same window per protocol (`iroh-sync/1` is docs sync, `iroh-bytes/4` blobs, `/iroh-gossip/1` gossip, `streetcryptid/pair/*` pairing)                                             |
| `conn.tx_bytes` / `rx_bytes` / `lost_bytes`        | totals over every connection                                                                                                                                                         |
| `conn.attempts` / `handshakes` / `closed` / `live` | dials, completed handshakes (both directions), closes, and connections open now. `live` that only climbs is a connection leak                                                        |
| `conn.unattributed_tx`                             | `ep.send_ip_bytes + ep.send_relay_bytes` minus `conn.tx_bytes`: what the endpoint sent that no completed connection accounts for (handshakes that failed, relay framing, net_report) |
| `runtime.tokio_tasks`                              | tasks alive on the node's runtime. Climbing with `memory.rust_live_bytes` is a task leak: every leaked task keeps its future                                                         |

A connection that moved more than 1 MiB in either direction also gets a `conn.closed` span when
it ends, with `conn.alpn`, `sc.peer`, `conn.side`, its byte totals, `conn.duration_ms` and
`conn.reason`.

```traceql
# Where one phone's bytes went, window by window.
{ name = "net.conns" && resource.service.instance.id = "cd736d206b" } | select(span.conn.tx_bytes, span.conn.unattributed_tx, span.conn.top_tx, span.conn.top_attempts, span.conn.live, span.runtime.tokio_tasks)

# Every big connection, fleet-wide.
{ name = "conn.closed" } | select(resource.service.instance.id, span.conn.alpn, span.sc.peer, span.conn.side, span.conn.tx_bytes, span.conn.rx_bytes, span.conn.duration_ms)
```

## Who answers a push (`trail.push.peer`)

Every push dials the stash and every friend with a durable ticket under ONE deadline,
`docs::PUSH_TIMEOUT_SECS` (30 s), and ends early once every dialled peer has reported, or
`PUSH_GRACE_AFTER_SETTLE` (3 s) after the first durable carrier — the stash, or a repeater carrying
our trail — finished. Repeaters are scheduled but never waited for: they can end a wait, never
extend it. A silent peer is still handed the data later: the namespace stays live, so it
reconciles whenever that peer next wakes. (Until 2026-11 the app predicted a per-peer budget from
presence — `peer-reachability.ts`, `trail.push.peer.app`, `peer.budget_ms`, `skipped` — and the
push carried those; pushing is native-only now and none of them exist.)

- **`trail.push`** — `sync.peers_requested` / `sync.peers_dialed`, `sync.repeaters_scheduled`,
  `entries_sent`, `peers_finished`, `peers_failed`, `peers_silent`, `finished`, and the carrier
  summary: `push.durable_via` (`stash` | `repeater` | `friend` | `other` | `none` — the role of the
  carrier that settled the push, else the most durable one that finished; `none` is a fix still
  only on this phone), `push.settled_by` (short id), `push.stash_finished`,
  `push.repeaters_finished`, `push.friends_finished`.
- **`trail.push.peer`** — one per dialled peer and per scheduled repeater: `peer.outcome`
  (`finished` | `failed` | `silent` | `unwaited` — a repeater nothing waited on that had not
  answered when the push stopped watching), `peer.role` (`stash` | `friend` | `repeater` |
  `other`), `peer.latency_ms`, `peer.answered`, `entries_sent`, `sc.peer`, and
  `peer.held_at_cut` for a peer still outstanding when the settle grace ran out (`true`: it looked
  awake and was waited for; `false`: let go). A `finished` row with `peer.held_at_cut = true` is a
  direct send the 3 s grace alone would have stopped watching. Its own duration is
  meaningless (opened after the fact); `peer.latency_ms` is the measurement.

`push.durable_via`, `peer.role` and `peer.outcome` are spanmetrics dimensions, so stash against
repeaters is a weeks-long PromQL question in both directions (`fix.provenance` is the receive
side). Tempo's metrics API refuses ranges over 3 h, so do not answer it with TraceQL metrics.

```promql
# How our fixes left, per hour: through the stash, a repeater, only friends' phones, or not at all.
sum by (push_durable_via) (
  rate(traces_span_metrics_calls_total{span_name="trail.push"}[1h])) * 3600
# Direct sends the hold kept: friends held at the cut, and whether they then finished.
#   { name = "trail.push.peer" && span.peer.held_at_cut = true } | select(span.peer.outcome, span.peer.latency_ms)
# How often each kind of carrier answers a push.
sum by (peer_role, peer_outcome) (
  increase(traces_span_metrics_calls_total{span_name="trail.push.peer"}[7d]))
```

```traceql
# Who actually answers. `silent` is the peer's doing; `failed` is the dial or the protocol.
{ name = "trail.push.peer" && span.peer.role = "friend" && span.peer.outcome = "finished" }
{ name = "trail.push.peer" && span.peer.outcome = "silent" }

# Answered, but only just inside the deadline. If this is common, PUSH_TIMEOUT_SECS is too tight.
{ name = "trail.push.peer" && span.peer.answered = true && span.peer.latency_ms > 20000 }

# What each push reached.
{ name = "trail.push" } | select(span.peers_finished, span.peers_silent, span.peers_failed)
```

**A caution about `durationMs`.** Tempo's `/api/search` returns the duration of the **trace**, not
of the span you matched. Reading it as the span's duration attributes the whole `bg.refresh` wake
to whatever child you searched for — which is exactly how an early pass at this mis-blamed
`trail.sync.app` (p50 571ms) for costs that belonged to `trail.push` (p50 30s). Take
`spanSets[].spans[].durationNanos`, or read `peer.latency_ms` here, which is unambiguous. The
`trail.push.peer` span's own duration is meaningless — it is opened and closed after the fact.

## Reading a dropped ping, end to end

1. **Did the phone even wake?** There is no `bg.wake` span: the location wake is native and emits
   none. Read `device.health` for device A's `service.instance.id` around the gap instead —
   `wake.wakes` counts the Core Location wakes in the interval, `location.wake_reason` says what
   last ran it, and `last_wake_age_ms` says how long ago. All zero or absent → the OS never
   delivered fixes (check battery saver / permission attributes on the last record it _did_ send).
2. **Did the policy gate it?** The native `engine.ingest` / `engine.heartbeat` span says
   `suspended=true` + `sc.drop_reason=sampling-suspended` when battery/motion suppressed
   publishing. (Absorbed fixes emit no span: most deliveries are absorbed and are not an outcome.)
3. **Did it die in the outbox?** The same span carries `enqueued`, `pending`, `overflow_dropped`
   and `slots_skipped`, and `published` / `reached` once the drain ran.
4. **Did it reach the replica?** `publish.fix` → `docs.write` gives you the `sc.entry_hash`. From here, one `{ span.sc.entry_hash = … }` query shows every other party
   that ever saw the envelope.
   4a. **Could anyone open it?** `docs.write` carries `dropped` next to `recipients`. When they are
   equal nothing was written at all — the envelope reached nobody. `sc.drop_reason` says why
   (`lapsed`, `no_session`, `no_sending_chain`, `state_unavailable`) and `dropped_peers` says for
   whom (`short_id:reason`). `lapsed` on both sides of a pair is a mutual lapse, which only
   `session.recover` heals: the follower's pass shows `requested=1`, the leader's a drain later
   `restarted=1`, the follower's after that `primed=1` (or an `adopted the leader's restarted
session` line on a read). `await_prekey>0` on the leader means the follower has published no
   prekey fresh enough to restart against (its control record is not reaching the leader, or the
   follower has not run for three days); `no_key>0` means JS has not mirrored that friend's
   receiving key and their profile is not in the replica, so our control record cannot be sealed
   to them. A Pixel 9 spent a week (2026-09-22..29) at `dropped == recipients` because recovery
   only ran on the JS publish path the native drain had replaced.
   `advanced` counts sessions that stepped onto a friend's new ratchet key this pass without a
   read. It is what keeps a pair inside `T_lapse` while neither app is open: zero on every pass
   of a phone whose friends are publishing means their envelopes carry no wrap for it (they
   have dropped it) or are not reaching its replica, and `lapsed` follows within a day.
   `no_sending_chain` that persists is a **stuck follower**: it never received the leader's first
   envelope on its session. After an hour it reports `desynced` and requests a restart; on
   2026-10-02/03 a Pixel sat in exactly that state for a day with nothing calling it broken.
   **A split pair** — `dropped=0`, envelopes going out, and the friend's Loki showing `ratcheted
envelope not opened` for exactly our `sc_seq` with `sc_drop_reason="no wrap in this envelope
belongs to us"` — is what revision 3's two-sided resync produced (2026-10-02, 10-03). With the
   leader-decided restart it should heal by itself; if it does not, read both sides'
   `session.recover` and the Loki lines `restarted the session as leader` / `adopted the leader's
restarted session` / `asked the leader to restart our session` (`sc_restart` label). Re-reads
   open as `Replayed` (`envelope already seen`) and never count as misses.
   4b. **Did it get OFF the phone?** `docs.write` reaches only peers syncing the namespace live at
   that moment. Look for `trail.push` from the same drain: absent means nothing pushed it (no
   durable peer tickets), `finished=false` or no `finished` `trail.push.peer` means nobody answered. Hour-long gaps in a friend's trail with healthy `publish.fix` spans
   are the signature of a publish path that never pushes.
5. **Did the stash see it?** `stash.entry.received` with the same hash. `wake_targets` is always **0**: the stash has no push
   tokens (ARCHITECTURE §10).
6. **Did device B recover it?** B pulls on its own schedule now — the periodic `bg.refresh`
   (~15 min requested, throttled further) or the 5-min live-request poll — rather than being
   woken. Follow
   `trail.sync` / `friend.pull` (`sync.entries`) → a `peer.contact{dir=recv}` from the serving
   peer → `trail.sync.app` (`recovered`) → `fix.received.app`. An entry that landed but never
   surfaced is unopenable (`ratcheted envelope not opened` in Loki), from an author B no longer
   counts as a friend (the replica read skips it without a span), or **stranded**: the record is
   in B's replica but its bytes are not, which B's next `trail.sync` reports as `sync.stranded`
   and tries to fetch. A gap of up to a pull interval between steps 5 and 6 is normal.

## Which build is this phone running?

Ask this **first**, every time. It has been the answer more often than any other single question,
and `service.version` cannot answer it: a test branch carries whatever version `package.json` last
released, so a branch build and the release it replaced report the same string. On 2026-08-30 two
iPhones both said `1.6.1` and were running entirely different code.

`app.commit` is the answer, and it is on every span and every log line already — `app.config.ts`
computes `extra.buildProvenance` (`EAS_BUILD_GIT_COMMIT_HASH`, falling back to `git rev-parse HEAD`)
and `identity.ts`'s `getBuildResource()` puts it on the OTLP resource. Alongside it:
`app.build_profile`, `app.build_id`, `app.native_version`, `app.native_build`.

Traces — it must be `select`ed, or it will not appear in the search response:

```traceql
{resource.service.name="streetcryptid-app"}
  | select(resource.service.instance.id, resource.app.commit, resource.app.build_profile)
```

Logs — `app_commit` is **structured metadata**, not an index label, so it filters with `|` and does
NOT show up in Loki's `/labels` listing (only `service_name` and `service_instance_id` do). That
absence is why it is easy to conclude it was never plumbed:

```logql
{service_instance_id="84f86b144a"} | app_commit="b3a0b0bccb45"
```

The same stream carries `device_model`, `device_id`, `os_version`, `app_build_profile` and
`app_native_build`, all as structured metadata.

## Reading silence

A phone that has stopped working produces _less_ signal, not more, so the usual "search for the
error" reflex finds nothing and reads as "everything is fine". Two mechanisms make that legible,
and it is worth knowing what each rules out.

**1. Late data still arrives.** The app ships telemetry from its durable SQLite journal
(`shipper.ts`), not from an in-memory queue, and marks a row sent only once the collector has
accepted it. A background wake with no network keeps its telemetry and delivers it hours later
**with the original timestamps** — so a gap that later fills in retrospectively was a connectivity
problem, and a gap that stays empty is a phone that genuinely did nothing. Before this, both cases
produced the same permanent hole, because the old exporter discarded any batch it could not POST.

**2. Liveness is asserted, not inferred.** `device.health` is emitted every periodic refresh and on
foreground resume. Its value is in the _mismatches_:

| Read                                                                                                | Means                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sharing.enabled=true` + `task.location_running=false`                                              | the OS is not delivering location — the core background failure                                                                                                                                                                                                                                                                                            |
| `perm.background` not `granted`                                                                     | "Always" was refused or revoked; iOS can downgrade it silently                                                                                                                                                                                                                                                                                             |
| `perm.accuracy=reduced`                                                                             | precise location off; every fix will fail the quality gate                                                                                                                                                                                                                                                                                                 |
| `task.refresh_status=restricted`                                                                    | Background App Refresh is off — the periodic task will never run                                                                                                                                                                                                                                                                                           |
| `task.refresh_registered=true`, `last_refresh_age_ms` huge or absent                                | the task is registered AND permitted, and the OS is simply not running it                                                                                                                                                                                                                                                                                  |
| `storage.backend=memory`                                                                            | outbox, friend pool and sharing intent are lost on every restart                                                                                                                                                                                                                                                                                           |
| `sharing.recipients` >= 1 while `sharing.native_recipients` is 0                                    | the JS pool and the native seal list have diverged. Every publish from the native drain path is sealed for nobody, and every other reading on this record looks healthy. Cost a full day on 2026-09-03                                                                                                                                                     |
| `ratchet.dropped` equal to `sharing.recipients`, `ratchet.dropped_lapsed` > 0                       | every recipient lapsed: publishing to nobody. Should heal within a couple of drains on both phones via `session.recover`; if it does not, check that span. Now read from the native seal, not the JS path                                                                                                                                                  |
| `telemetry.queued` large and growing                                                                | the device is fine; it cannot reach **us**                                                                                                                                                                                                                                                                                                                 |
| `last_wake_age_ms` much larger than the publish age                                                 | it is being woken and choosing not to publish — read the drop spans                                                                                                                                                                                                                                                                                        |
| `location.state=stopped` + `location.fence_registered=false`                                        | parked with no way out — it will not wake until something else relaunches it                                                                                                                                                                                                                                                                               |
| `location.state=moving` + `location.candidate_pending=true`, `candidate_age_ms` climbing past 180 s | a stop that is not converting: the dwell is being starved of deliveries, so `stopped` — and the fence and coarse clock it installs — is never reached. Cost an iPhone two hours on 2026-09-02                                                                                                                                                              |
| `location.candidate_fence_armed=true` while `anchor_armed=false`                                    | the tripwire under a phone that only _looks_ settled. Speculative and correct; it is what answers a departure too short for SLC                                                                                                                                                                                                                            |
| `location.state=moving` + `location.moving_fence_armed=false`                                       | a moving phone with no fence under it: a background-relaunched process then only wakes on SLC (~500 m) or a visit, which is how a walk on 2026-10-11 produced six positions in fifty minutes. `wake_reason=moving_fence` is the fence doing its job                                                                                                        |
| `location.state=moving` + a large `last_publish_age_ms`                                             | Core Location is delivering and nothing is anchoring — check the gate                                                                                                                                                                                                                                                                                      |
| `last_publish_age_ms` small, `last_push_age_ms` large                                               | publishing into its own replica and reaching nobody — the delivery targets                                                                                                                                                                                                                                                                                 |
| `location.wake_reason=periodic` and never anything else                                             | iOS: parked, ticking on the coarse stream. Publishing, and healthy                                                                                                                                                                                                                                                                                         |
| `location.state=stopped` + `location.anchor_distance_m` in the km                                   | parked, and nowhere near the anchor: the stop fence is not firing                                                                                                                                                                                                                                                                                          |
| `location.wake_reason=coarse_departure`                                                             | the fence missed a departure and the parked clock caught it — count these                                                                                                                                                                                                                                                                                  |
| `location.stop_via=visit` or `refresh`                                                              | the phone was parked by a `CLVisit` arrival or a `BGProcessing` wake, not the ordinary dwell: its process was relaunched in the background and suspended mid-dwell. Expected, and the share is the measure                                                                                                                                                 |
| `location.stop_via=resumed`                                                                         | a `coarse_departure` the first precise fix contradicted: the phone never left, and parked again on the stop's original anchor. Counts the coarse stream's false departures                                                                                                                                                                                 |
| `location.departure_unverified=true` lingering                                                      | a coarse departure no precise fix has answered. The stop's fence is still armed and the wire still says `parked`; a phone stuck here is producing nothing better than Wi-Fi/cell fixes                                                                                                                                                                     |
| `location.speculative_stop=true`                                                                    | a background-launched process told the wire `parked` on a fenced stop candidate before the dwell confirmed it. Expected on relaunched iPhones; `location.runtime` `transition reason=speculative_stop` marks each one, `speculative_retracted` each one a re-centre or abandon took back                                                                   |
| `location.last_visit_age_ms` absent on a phone that has been out and come home                      | the visit service is not delivering on that device, so a background-relaunched process there can only park on a `refresh` wake                                                                                                                                                                                                                             |
| `location.visit_pending=true` on a phone that is not moving                                         | the OS reported an arrival and no fix has placed it. It is persisted and the stream is unfiltered to fetch that fix, so this should clear within one wake; on 2026-10-06 it was the evening's silence                                                                                                                                                      |
| `location.auth_status` not `always` while `perm.background=granted`                                 | the two disagree; Core Location's own read is the one that governs                                                                                                                                                                                                                                                                                         |
| `wake.bg_launches` climbing while `wake.js_boots` tracks it                                         | background launches are still booting the whole React Native bundle — the deferral is not working                                                                                                                                                                                                                                                          |
| `wake.cpu_ms_max` approaching 48000                                                                 | not "high": that is `MXCPUExceptionDiagnostic`'s threshold, the constant all 41 exceptions in the 2026-09 window reported                                                                                                                                                                                                                                  |
| `wake.window_open=true` on a record that is not mid-wake                                            | a previous wake never closed its window — the process was frozen or killed inside it                                                                                                                                                                                                                                                                       |
| `wake.windows_orphaned` > 0                                                                         | that many windows were left open by a process that died inside them and discarded by the next one; their CPU is not in any total. Before v4.8 they were folded in, which is why older `cpu_ms_*` groups can sum past `cpu_ms_total` and `wall_ms_total` can exceed the interval                                                                            |
| `wake.wakes` large with `wake.syncs` at 0                                                           | the phone is being woken and publishing, but never pulling — friends' fixes only arrive on foreground                                                                                                                                                                                                                                                      |
| `wake.pull_expired` or `wake.pull_stranded` > 0                                                     | iOS cut a pull off or froze the process inside one — read `friend.pull`; the counters survive what the spans may not                                                                                                                                                                                                                                       |
| `wake.pull_overruns` > 0                                                                            | a pull came back well past its budget: the process was suspended mid-pull                                                                                                                                                                                                                                                                                  |
| `wake.pull_delivered` small against `wake.syncs`                                                    | most pulls bring nothing — the friends are not publishing, or the stash is not reachable                                                                                                                                                                                                                                                                   |
| `wake.pull_no_time` climbing                                                                        | wakes arrive with too little background time left to give a pull a budget                                                                                                                                                                                                                                                                                  |
| `wake.publish_expired` or `wake.publish_stranded` > 0                                               | iOS cut a native publish off mid-seal or mid-push (`expired`), or the process died holding its assertion (`stranded`). Whatever was sealed waits in the replica for the next push; read `location.runtime{event=publish_assertion}` for the lane                                                                                                           |
| `wake.publish_push_deferred` climbing                                                               | publishes are sealing with no background time left to push — the wakes are too short for the peers, or a claim and its fix are sharing one wake. Each one asks for a `NativeRefreshTask` wake                                                                                                                                                              |
| `wake.publish_held_ms_max` near 30000                                                               | a publish used the whole ~30 s allowance an assertion buys. `publish_held_ms_total / publish_begun` is the typical hold                                                                                                                                                                                                                                    |
| `wake.refresh_fired` small against `wake.refresh_submitted`                                         | iOS is accepting refresh requests and not running them. On 2026-12-03 eleven iPhones asking every 15 min got ~60 runs in a week, 44 on the charging field-soak SE. `wake.refresh_overdue_ms` (ours) and `wake.refresh_os_overdue_ms` (from `getPendingTaskRequests`, probed at foreground) climbing past hours is a request iOS holds and will not start   |
| `wake.refresh_submit_failed` > 0                                                                    | `BGTaskScheduler.submit` threw; `wake.refresh_last_submit_error` is the code (1 unavailable, 2 too many pending, 3 not permitted). Each one is also `location.runtime{event=refresh, reason=submit_failed}`                                                                                                                                                |
| `wake.refresh_fired` above `_completed` + `_expired` + `_skipped`                                   | runs the process did not survive. `wake.refresh_delay_ms_max` is the latest a run came against its earliest date; `wake.refresh_registered=false` means the handler never registered and no run can fire                                                                                                                                                   |
| `wake.push_enabled` true, `wake.kit_on_disk` true, `wake.ext_begun` at 0 for a day                  | no push is reaching the extension: no token (`wake.push_registration_error`, `wake.push_upload_failed`), location is not `Always`, Low Power Mode, the app was force-quit, the build lacks the entitlement, or the service is down                                                                                                                         |
| `wake.silent_token_age_ms` present, `wake.silent_received` at 0 for a day                           | iOS is not delivering silent pushes to this phone: it rations them and sends fewer to an app that gets many, drops them in Low Power Mode, and never delivers to an app its owner force-quit. `wake.silent_registration_error` or `wake.silent_upload_failed` instead means the service never had the token. Location pushes (`wake.ext_*`) are unaffected |
| `wake.ext_died` above 0, or `ext_begun` above `ext_ended`                                           | wakes the extension did not survive: read `ext_footprint_peak_max` and `wake.extension`'s `memory.available_bytes` for memory, `ext_wall_ms_max` for time                                                                                                                                                                                                  |
| `wake.ext_no_kit` / `ext_kit_expired` / `ext_kit_used_up` climbing                                  | the app is not leaving a kit: `wake.kit_mint_error`, `wake.kit_recipients` at 0 (no friend to seal for), or the app has not run for a day                                                                                                                                                                                                                  |
| `wake.ext_unsent` climbing                                                                          | nobody took the envelope: `ext_last_iroh` says why (`none` = no stash or repeater carries the trail, `bind_failed`, `skipped`), and `trail.push.peer` under `wake.push` names each carrier's answer. A stash that restarted and forgot the trail refuses the sync; only the app can grant again, on its next run                                           |
| `wake.ext_fix_fresh` small against `wake.ext_published`                                             | wakes are resending the last known position: no fresh fix came within 8 s (`wake.extension`'s `wake.fix`)                                                                                                                                                                                                                                                  |
| `bg.refresh.expired` present at all                                                                 | iOS is cutting the periodic refresh short. Invisible before this span existed: a terminated refresh and one that was never scheduled both leave a span that never ends                                                                                                                                                                                     |

`location.*` comes from the native runtime's `nativeBackgroundState()` (`BackgroundLocationRuntime`
on iOS). It exists because `task.location_running=true` is true of a parked phone and of a broken
one alike — on 2026-08-30 an iPhone reported exactly that while 88 minutes past its last publish,
and no other span could separate the two. Note `auth_status`, not `authorization`: the event log
redacts any key matching `/authorization|password|psk|secret|ticket|token/i`.

**On iOS, `device.health` is foreground-only, and liveness is read from publishing instead.** A
background wake there no longer starts React, so nothing JS-side is running to emit a record. Its
absence therefore means "nobody opened the app", which for an ambient location app is the normal
state of most phones most of the time — not a fault. The two absence tiles require BOTH no
`device.health` and no `publish.fix` in the window for this reason, and are keyed on
`service_instance_id` rather than `device_id`: that is the join key the app and the Rust core
share, and native-lane publishes carry no `device.id` at all. A phone that is still publishing is
alive whether or not anyone opened it; a phone doing neither has gone dark.

This is also why the launch bootstrap re-applies the OTLP endpoint on a JS-free wake — without it
the Rust core would ship nothing, and the only remaining liveness signal would go with it.

`wake.*` comes from `BackgroundWakeLedger` (iOS only), and is the one block here that describes the
_interval between records_ rather than the phone at the instant of reporting. It exists because
everything else in this document infers the background execution budget from silence after the fact
— a climbing `last_refresh_age_ms`, a gap between records, a MetricKit exception delivered on the
launch AFTER the one that offended. The ledger is durable UserDefaults counters rather than spans,
for the same reason `init-watermark.ts` is: a wake that ends before it can ship cannot describe
itself, and on a JS-free wake there is no journal to write to. `recordDeviceHealth` is the only
caller allowed to reset them, so two records in the same minute cannot each take half the counts.

**Battery is `ios.metrics`, not `wake.*`.** The ledger sees background windows only and nothing of
the hardware. MetricKit's daily payload does: `metric.cpu_ms` / `metric.gpu_ms`, the location
hardware's time at each accuracy (`metric.location_nav_ms`, `_best_ms`, `_10m_ms`, `_100m_ms`,
`_1km_ms`, `_3km_ms` — the first three are GPS), bytes by radio (`metric.cell_up_bytes`, …),
`metric.foreground_ms` / `background_ms` / `background_location_ms`, and how runs ended
(`metric.bg_exit_*`, `metric.fg_exit_*`). One span per day per phone, emitted on the next
foreground launch, with `window_begin_ms` / `window_end_ms` and the `diag.app_build` it measured:

```
{ name = "ios.metrics" } | select(resource.service.instance.id, span.diag.app_build, span.metric.cpu_ms, span.metric.location_10m_ms, span.metric.location_3km_ms, span.metric.cell_up_bytes, span.metric.background_ms)
```

Absent on Android, and on any iOS binary older than the export — **absent, never zero**. A zero
would read as "nothing happened" when the truth is "nobody was counting".

`last_fix_age_ms`, `last_publish_age_ms` and `last_push_age_ms` are read from the **native** gate
state, not from the JS watermark row. The drain moved into Rust and the row's writers went with it,
so for a while the row kept whatever it last held and this record reported that as fact — on
2026-08-31 an iPhone showed a publish age of 672 minutes through an afternoon in which it published
37 envelopes. A build whose binary predates the export falls back to the row. Publish and push stay
two separate stamps on purpose: the gap between them is a phone talking only to itself.

`anchor_distance_m` and the `coarse_departure` wake reason exist because `stopped` used to have a
single way out. On 2026-08-31 an iPhone parked at 05:10 UTC and was still parked at 14:55 with its
anchor untouched, across a drive to work — `fence_registered` read `true` the whole time, and the JS
revive fence was silent through the same window. Every other attribute read healthy, and "still
parked" is indistinguishable from "still at home" without a distance. The parked coarse stream now
also serves as a backstop exit (`considerDeparture`), so `coarse_departure` appearing at all means
the fence is unreliable on that device rather than that anything is broken now.

The top row of the device-health dashboard carries those checks as counts — devices with no
`device.health` in 2h, `wake.wakes` at zero across consecutive records, any terminal
native-runtime state, and publishes with no pushes. They are **deliberately not alerts**: nothing routes to Alertmanager or Discord. The
conditions are worth seeing when you open the page, not worth waking someone for, and a rule that
pages at 3am for a phone in a pocket would be turned off within a week anyway.

Each tile ends in `or vector(0)`, which matters more than it looks: an empty PromQL result renders
as "No data", which is indistinguishable from a broken query — precisely the ambiguity this
dashboard exists to remove. A hard `0` says the check ran and found nothing.

## Privacy posture

- Join keys are 10-hex-char truncations — enough to correlate a dev session, not full identities.
- The stash redacts exported **log bodies** with the same `redact_log_line` as its console output.
  Span/log _attributes_ from dependencies (e.g. iroh's socket addresses on the phones' logs) are
  NOT redacted — which is exactly why this endpoint must always be a developer-controlled
  collector, never a hosted log service, and why production builds never configure one.
- Location coordinates are never put on spans by our instrumentation. Since the shipper drains the
  journal rather than exporting directly, everything sent is additionally run through the journal's
  redaction (`sanitize` in `event-log.ts`) on the way in — a strict improvement over the old path,
  which shipped raw attributes.
- **An OTLP collector accepts whatever is POSTed to it unless you put auth in front.** Fine for a
  LAN stack that only exists while you are looking at it. Any collector reachable from the public
  internet wants a bearer token or mTLS in front of it before phones are pointed at it, or it will
  eventually be found and written to.
  Note that the endpoint cannot be kept secret by hiding it: `EXPO_PUBLIC_*` values are inlined
  into the app bundle, so anyone with the binary can read it out. Not publishing it narrows
  drive-by discovery; only auth on the collector actually closes it.
