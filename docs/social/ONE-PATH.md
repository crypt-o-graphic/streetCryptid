# One group, one send, one receive

> Status: **proposal for review (2026-12-27). Not built.** It replaces the read-kit proposal
> from earlier the same day, and it would retire the wake kit (`wake_kit.rs`,
> [`LOCATION-PUSH-PLAN.md`](./LOCATION-PUSH-PLAN.md)). It needs an amendment to
> [`FORWARD-SECRECY.md`](./FORWARD-SECRECY.md), drafted at the end.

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

1. Cross-process lock, and the six stores stop caching. No behaviour change.
2. The core keeps friends' latest positions; receive becomes one function; JavaScript reads it.
   This alone gives background receive on both platforms.
3. Move the state directory into the group.
4. The push extension runs the real drain. Delete the wake kit.
5. The widget extension: join the group, run receive, draw.

Steps 1 and 2 are worth doing even if the rest is dropped.

## Open questions

- **Does iOS let a widget extension open a QUIC connection?** Unverified; needs a phone.
- **Does the real drain fit the push extension?** It ran in about 5 MB with the kit. The drain
  adds session recovery; it should be measured, not assumed.
- **How does the widget draw?** It will hold a position and has no map tiles. Unchanged from the
  earlier proposal: move the dot inside a picture the app drew, share the tile cache, or show
  the age only. With one group, sharing the tile cache is at least possible.
- **Does the lock need to cover the outbox across a push?** An entry must not be sent twice by
  two processes that both saw it queued. Likely a "taken by" mark inside the file.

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
