# One group, one send, one receive

> Status: **steps 1 to 3 are built on `feat/one-path` (2026-12-27), and the first half of step 4
> (2026-12-28): the push extension runs the app's drain (`wake_drain.rs`).** The wake kit
> (`wake_kit.rs`, [`LOCATION-PUSH-PLAN.md`](./LOCATION-PUSH-PLAN.md)) is still minted and is
> what a wake falls back to; it is deleted once the drain has run on a physical iPhone. See
> "Order of work" for what each step turned out to be. The amendment to [`FORWARD-SECRECY.md`](./FORWARD-SECRECY.md) for step 2 is in
> that document (§4.4); the one for steps 4 and 5 is still the draft at the end of this one.

## The idea

Three processes can run on an iPhone: the app, the Location Push extension, and (soon) a widget
extension. Today each one that is not the app gets its own adaptation. The push extension spends
pre-made tickets from a kit. The widget was about to get a second kit for reading.

Both adaptations exist for one reason: the app's state can only be used by the app. Remove that
reason and they go away:

- **One App Group** holds the node's state directory.
- **One lock** across processes guards it.
- **One send** (`DrainEngine`) and **one receive** run in whichever process is awake.

A process is then just "something that woke up". It takes the lock, does what the app would have
done, and writes the result where the app will find it.

## Why the adaptations existed

`wake_kit.rs` says it: the extension "runs while the app is suspended with every store claimed
and cached in the app's memory, so it can share none of them".

I checked each store for that:

| Store                                 | Keeps a copy in memory?                       |
| ------------------------------------- | --------------------------------------------- |
| Ratchet sessions (`session_store.rs`) | No. Every use loads from disk and saves back. |
| Publish counter (`seq_store.rs`)      | Yes                                           |
| Gate state (`gate.rs`)                | Yes                                           |
| Outbox (`outbox.rs`)                  | Yes                                           |
| Own-trail log (`own_log.rs`)          | Yes                                           |
| Recipients (`recipients.rs`)          | Yes                                           |
| Namespace book (`ns_book.rs`)         | Yes                                           |

The ratchet, which is the store where a second writer means key reuse, is already written the
right way. The other six are small files that cache themselves in memory for convenience. That
cache is what a suspended app would hold stale while another process wrote.

The single-writer guard (`durable::claim_dir`) is a set inside one process. It cannot see another
process at all. `FORWARD-SECRECY.md` §4.2 already names the alternative: "a cross-process guard
(file lock on the state store)".

## What changes

1. **The state directory moves into the App Group** (`group.com.unrealjune.streetcryptid`, the
   one that exists). The widget extension joins that group. There is no second group.
2. **A cross-process lock replaces the in-process claim.** One lock file in the state directory,
   taken for each short operation: load, derive, persist. Never across a network call or an
   `await`.
3. **The six caching stores stop caching.** Each reads its file under the lock, changes it, and
   writes it back, as the session store does. They are a few hundred bytes each.
4. **The core keeps each friend's latest position.** One record per friend, overwritten, in the
   state directory. Today only the app's JavaScript opens envelopes and it keeps the result in
   its own database, so nothing native can receive. Receive becomes one core function: pull,
   open, write the latest position, announce. JavaScript reads the result; it no longer opens.
5. **Extensions call the same two functions the app does.** The push extension runs the real
   drain. The widget runs the real receive, then draws.

## What gets deleted

- `wake_kit.rs` and its tests: tickets, `kit.bin`, `spent.bin`, the kit's expiry, the "stale kit"
  rule, minting on background, the read-back of what the extension published.
- The copied plan in `wake_publish.rs` (last position, parked state, limits, recipients). The
  extension reads the real ones.
- The read kit, and `SessionManager::peek` from the spike. A widget does a real read.
- The second App Group and the snapshot-only data flow designed for the widget.

## The one difference that stays

The app's iroh replica is a database on disk that a suspended app still holds open. An extension
cannot open it. So an extension brings up a short-lived node with its replica in memory and a
throwaway network identity, as the push extension does today and the spike does for reading.

That is a difference in where the replica's bytes sit, not in the path. Both kinds of node are
driven through the same `TrailDocs` push and pull, and one builder makes the short-lived kind for
both extensions. The spike's memory work (accept only document sync, close each friend's document
after reading it) belongs to that builder.

## Rules

Each is meant to become a test.

1. **The lock is held only inside synchronous code.** iOS ends a process that is suspended while
   holding a file lock in a shared container. Short and synchronous means that is a rare kill of
   a process that was being suspended anyway, never a deadlock: the kill releases the lock.
2. **Nothing is read outside the lock and used inside it.** No store hands out state that
   outlives the lock.
3. **Persist before publish, unchanged.** The lock covers load, derive, persist and seal. The
   push happens after it is released.
4. **Two processes may send at once, and that is fine.** The lock gives them different counters.
   Readers keep the highest, as they do now for a duplicate.
5. **A read is a read wherever it runs.** It steps the ratchet, writes the friend's latest
   position, and counts a miss, exactly as the app's does. The app finding an envelope already
   opened reads the stored position.
6. **A friend's position is still only the current one.** One record, overwritten. No history.
7. **Before first unlock nothing runs.** Every file and the keychain item are
   until-first-unlock, as today.

## What this costs

- **The widget process holds everything the app does**: the identity key and every session. The
  separate group was chosen to avoid that. On a seized phone it changes nothing, since the keys
  are on the phone either way. What it adds is a third process that parses network input with
  those keys in memory.
- **A real migration.** The state directory moves once, on upgrade. The ratchet moving is the
  sensitive part: a failed or half-done move must fail the start, never mint a new state.
- **The wake kit shipped this month and works.** Replacing it is churn in exchange for one path.
- **More disk syncs.** Six stores that wrote occasionally now read and write per operation. At
  one publish per several minutes that is small, but it is on the publish path.
- **JavaScript changes.** The app stops opening envelopes itself and reads the core's latest
  positions. This was needed anyway for any background receive.

## Order of work

Each step ships alone and leaves the app working.

1. **Built.** Cross-process lock (`durable::StateLock`: a file lock on the state directory plus
   a re-entrant in-process half, never held across an `await`), and the stores a second process
   needs read their file under it before every use: the publish counter, the gate, the outbox
   and the own-trail log, with the ratchet's critical section inside the same lock. No
   behaviour change for one process. `tests/state_lock.rs` runs four processes against one
   counter. Left alone on purpose: the recipients store and the namespace book, which only the
   app writes and only at moments a person chose; they need the same treatment before a second
   process **reads** them (step 4).
2. **Built.** The core keeps each friend's newest position beside that friend's sessions
   (`SessionManager::open_keeping`, `sessions/<peer>.pos`), and `receive_from_replica` is the
   one place an envelope is opened. Every pull receives. JavaScript did not have to change how
   it reads: its read is handed what it has not seen, including what another process opened.
   Its own copy of friends' positions is still there as the map's launch cache; removing it is
   a cleanup, not a dependency.
3. **Built for iOS.** The state root moves into the group in one rename
   (`WakeShared.resolveStateRoot`). Android needs no move: its widgets run in the app's process.
4. **Half built.** The push extension runs the real drain (`wake_drain.rs`): `DrainEngine` over
   the stores in the group, sealed by the function the app's node seals with
   (`seal_ratcheted`), and carried out through the in-memory replica the kit's publish already
   used. It turned out to need no node at all, only the stores, and one thing that was not on
   disk: the iroh-docs author key, which the node now keeps beside the namespace book
   (`trail-author.key`). The carriers, the relay settings and the recipients were already
   files; only the app writes them, and a wake opens them fresh, so they needed no change (the
   seal report, which a wake does write, is read from its file). `tests/wake_drain.rs` runs it
   as a second process while the app's node holds every store, and the app then carries on
   from the counter, the ratchet and the trail log the wake left. Two differences from the
   app's drain remain, both shared with the kit: an envelope no carrier collected is gone with
   the wake's replica, and session recovery does not run (a wake holds no friend namespace).
   **Not done: deleting the kit.** A location push cannot be delivered to a simulator's
   extension, and this is the path that keeps a parked phone on the map, so the kit stays as
   the fallback (`not_ready`) until `wake.push{wake.path=drain}` has been seen from a
   physical iPhone. Then: delete `wake_kit.rs`, `WakeKitMinter`, the kit half of
   `wake_publish.rs` and the fallback in `LocationPushService.swift`.
5. **Built, on both platforms; untested on a physical phone.** `widget_receive.rs` is the
   receive for a process with no node: open the sessions in the group, pull
   (`friend_peek::pull_sealed`), open with `receive_into` (the node's receive, now a function),
   return each friend's newest position. `tests/widget_receive.rs` runs it as a second process
   beside a live node. `widget_scene.rs` is what a widget calls: that receive, then the place
   name of each friend and what each map shows (`widget_map.rs`): a request and the map tiles
   it needs. The picture is drawn from those by the app's own map code (below), so a widget's
   map is the app's map, and the platforms only lay it out
   (`ios/widget/FriendsWidget.swift`, `android/.../widget/`). The iOS target
   (`plugins/withFriendsWidgetExtension.js`) is the push extension's target with another
   extension point, in the same group, and is in every build (iOS 17 and later;
   decided 2026-12-28). How it draws:
   - **One renderer, in Rust** (`modules/iroh-location/map-render`, 2026-12-29). The core
     drew maps itself at first, a second drawer that followed neither the app's look nor its
     colour scheme. Then (2026-12-28) the widget ran the app's TypeScript renderer in a bare
     Hermes runtime on CPU Skia, which was the app's picture at the cost of an engine and a
     Skia in a process with about 30 MB. Now the renderer is a Rust crate the core links: a
     port of the app's dot field and overlays, held to the app's pixels by a harness
     (`bun scripts/map-shot.ts --dump`, `map-render-shot --compare`). The platform asks the
     core for each picture (`drawWidgetMap`) and gets RGBA back; there is no bundle, engine
     or bytecode in the widget. The phone app's own map is drawn by the same crate
     (`renderMapRegion`). The colours are the scheme chosen in the app, light and dark,
     written to the widget file with the chrome the app derives from it (`widgetTheme`), and
     written again when the scheme changes; with none written the renderer uses the default
     scheme it carries (`default_palette.json`, held to the app's by a test).
   - **Tiles come the way the app's do**: the z10-anchored bundle stream (`/bundle/v3`), never
     a fine tile coordinate, at the tile zoom the app uses for that view (buildings are z14
     only, so a near frame is held to camera zoom 14 or more; z11 at the widest). The stream
     is written to disk as it arrives, checked stage by stage, stopped once the stages a
     picture needs are in (the labels stage is never fetched), and resumed by range. Tiles
     are read out of the file one at a time and cut to the frame, so a 25 MB bundle costs a
     widget a few hundred kilobytes of memory (`widget_tiles.rs`).
     The cache (`Library/Caches/widget-tiles` in the group) is emptied after every refresh of
     every bundle the positions in hand did not need, so it is not a record of where anyone
     has been. It does not read the app's own tile cache yet: that is an expo-sqlite database
     of single tiles in the app's container, and moving a SQLite file a background-resident
     app holds open into the shared container invites the `0xDEAD10CC` kill.
   - **Place names come out of those tiles** (`place_name`, the rule in `map/core/readout.ts`),
     never from a geocoder.
   - **The friends map is a list of stops worked out from the positions in hand** (`stops`):
     friends within 2.5 km of each other are one stop, a friend near nobody is a stop of
     their own, wherever in the world. Nothing about a stop is stored; the next refresh works
     them out again. There are no saved places and no regions.
   - **On Android the widget is in the app's process**, where a session store has one holder.
     With a node alive (the foreground service's, or the app's) the widget asks that node
     (`LocationNode::widget_scene`): it reads what the node's sessions hold and dials nobody,
     so it is as fresh as the app's own background pull. With none, it makes the same call the
     iOS extension makes, at most one pull a minute; the core pulls first and opens the
     sessions only for the receive, so a node starting meanwhile is not refused its store for
     the length of a dial. A start that lands inside that receive (milliseconds) is still
     refused once and retried by the app; nothing serialises the two yet.
   - **What the app hands over** (`setWidgetRoster`, `social/net/widget-data.ts`): friends'
     names, sigils and colours, the tile server's address, our own explored hexes, this
     week's counts and the colour scheme. Never a position.

Steps 1 and 2 are worth having even if the rest is dropped.

## Open questions

- **Does iOS let a widget extension open a QUIC connection?** On the simulator, yes: with the
  app quit, a refresh pulled and opened a friend's new envelope (2026-12-28). Unverified on a
  phone.
- **Does the real drain fit the push extension?** It ran in about 5 MB with the kit. The drain
  adds session recovery; it should be measured, not assumed.
- **Does the widget fit its memory?** On the simulator, yes (2026-12-28): with every map
  widget placed and three stops on the large Friends map, the extension's footprint peaked at
  21.8 MB and rested at 15.2 MB. That was with the Hermes and Skia renderer, at two pixels a point (three
  peaked at 29.3 MB). With the Rust renderer (2026-12-29) the same simulator and widgets peak
  at 22.3 MB and rest at 15.8 MB, against 27.2 to 27.7 MB and 19.7 MB measured the same hour
  on the build before it. Unmeasured on a phone, where a widget has about 30 MB; that run gates merging. Each
  pass logs `[sc-widget] … core_mb= end_mb= peak_mb=`.
- **Does the lock need to cover the outbox across a push?** Settled without one: the outbox
  commits only the fix it peeked, so two processes that both send the head produce a duplicate
  envelope (harmless, the slot is last-write-wins) and never remove a fix nobody sent.

## Proposed amendment to FORWARD-SECRECY.md

In §4.2, replace "A second process gets keys, never state" with:

> - **Every process uses the one store, under one cross-process lock.** The node's state
>   directory is in the App Group, and the app, the Location Push extension and the widget
>   extension all run the same send and receive against it. The single-writer rule above is
>   enforced by a file lock on the state directory, held across _load → derive → persist → seal_
>   and never across a network call. No store keeps state in memory between operations, so a
>   suspended process holds nothing that another can make stale. Keys are never copied out of
>   the store: there is no kit, no ticket and no second sealed file.

In §6, to the storage table's prose:

> The durable root is the App Group container on iOS, so that every process of the app can open
> it. It is excluded from backup there exactly as before, and the exclusion is stamped before
> the first write.
