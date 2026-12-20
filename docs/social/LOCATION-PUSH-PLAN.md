# Plan: wake a parked iPhone with a Location Push Service Extension

Status: revision 2, 2026-12-19. The kit (phase 3) is built in the Rust core, with nothing minting
or spending it yet; the rest is a proposal. It replaces the timed silent push
(`PushWake.swift`, PR 261) once it works.

## The goal

A timed push starts a small extension. The extension takes one fresh position and publishes it the
way the app does: sealed for each friend, written to our trail namespace, and pushed over iroh
to the stash and to the repeaters carrying our trail, from where friends pull it.

The app keeps its node exactly as it does today. Nothing about when the app holds, starts or stops
its node changes.

## The idea: the app seals ahead, the extension spends

The app and the extension never write the same state, so there is nothing to lock.

`SessionManager::next_wraps` already produces everything one envelope needs from the ratchet: one
message key per friend, with every counter persisted before it returns. Its own contract says a
set that is never sent "burns those counter values, which the next publish steps past". So the app
can call it a few times in advance and put the results aside.

- **The app writes a wake kit.** When it finishes a wake's work, once, before iOS can suspend it,
  it mints a small number of tickets (about twelve, a day of two-hourly wakes). A ticket is a reserved `seq`
  and a `WrapSet`. The kit also carries what a publish needs and the extension cannot read from
  the app: the namespace and author secrets, the delivery config, and the stop the app last
  declared. It is one file, replaced whole, written only by the app.
- **The extension spends one ticket per wake.** It takes a fresh fix, seals it with the same
  `seal_v3` under that ticket, writes the entry and sends it. It records which ticket it used and
  what it published in a file only it writes.
- **The app reads that file on its next run** to learn what went out (its own trail, the gate's
  last known fix).

Each file has one writer. A ticket is used at most once, because only the extension spends them and
it marks one spent before it sends.

### Why this is safe

- **No key reuse.** The ratchet positions in a kit were advanced and persisted by the app before
  the kit was written. The app can never produce them again.
- **Ordering.** A friend keeps the highest `seq`, and the ratchet stores no skipped keys, so a
  ticket is useless once the app has published anything after it. The app therefore deletes the kit
  the moment it publishes, and mints a new one when that wake's work is done. A stale ticket that
  is sent anyway is harmless: the friend refuses it as `NotAhead`, and `note_miss` ignores a `seq`
  it has already passed, so it cannot start a session restart. The extension still skips a wake
  when the app has published recently, and checks the kit is the one it read just before sending.
- **Lapse and revocation.** A kit expires (24 hours, or sooner if a session would lapse), and the
  app deletes it whenever the recipient set changes. A removed friend's ticket keys are gone with it.
- **Cost.** Minting advances each friend's ratchet twelve positions and saves each session once
  (a new batch call beside `next_wraps`, so it is one write per friend, not twelve).

### What the fleet says (week to 2026-12-19, twelve iPhones)

- iPhones do run often, in bursts: 15 to 60 publishes a day each, several inside one hour.
- Then they go quiet. Each phone published in only 16 to 70 of the week's 168 hours, every one had
  between 2 and 17 gaps longer than two hours, and the longest gap per phone was 14 to 89 hours.
- So a kit is replaced a handful of times a day, once per burst and not once per publish, which is
  why minting waits for the end of a wake. At ten mints a day that is 120 ratchet positions per
  friend per day against an acceptance window of 131,072.
- And the extension's wakes land in the long gaps, which is where the silent phones are.

These counts come from span metrics, which are stamped on arrival, so a phone that was offline and
caught up later reads as quieter than it was.

### The one window that stays open

The extension can take a ticket just before the app wakes and publishes. Its envelope then lands
in our trail's single slot after the app's newer one and replaces it there. A friend who had
already read the app's envelope refuses the ticket's as a replay and loses nothing. A friend who
had not reads nothing new from that slot until our next publish. The extension checks the kit is
still on disk just before it sends, which narrows this to the moment of the send; closing it
would take the lock this design exists to avoid.

### What changes in the forward-secrecy model

Message keys for a few future envelopes sit on disk until used. The ratchet state that derives
every future key already sits beside them, so a seized phone learns nothing more. FORWARD-SECRECY.md
needs an amendment that says so, and the kit needs the same file protection and backup exclusion as
the session store.

## One implementation

- Sealing: `next_wraps` and `seal_v3`, unchanged. The extension calls `seal_v3`.
- The entry and its delivery: the same iroh-docs code (`TrailDocs::write` and `push`), run by a
  small short-lived node in the extension with an in-memory copy of our own namespace. Every
  wake goes over iroh: the stash's HTTP batch endpoint is being shut down.
- The motion decision ("still at the declared stop, or left it"): the gate's existing function,
  called with the stop the kit carries.

## To verify before building

| Question                                                                                  | Why it matters                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Can we get the `com.apple.developer.location.push` entitlement?                           | Without it nothing ships.                                                                                                                                                                       |
| Does the extension run when the app is suspended, was force-quit, or the phone is locked? | The reason to prefer it over silent push.                                                                                                                                                       |
| Memory and time for a real publish in the extension                                       | Reported limits are about 24 MB and 30 s. A bare node took 7 MB and 0.2 s on a Mac.                                                                                                             |
| Which network identity the extension's node uses                                          | The app's would put two endpoints on one id while the app is suspended. iroh-docs accepts a sync by namespace, whoever the peer is; whether our repeaters also check the peer is not confirmed. |
| Does it run before the first unlock after a reboot?                                       | Expected no: the kit and keys are unreadable then.                                                                                                                                              |
| Does Apple accept pushes sent on a timer?                                                 | Its docs describe a request from another person.                                                                                                                                                |

## Phases

1. **Gate 0.** A throwaway extension on a real iPhone answers the Apple questions above. Needs the
   entitlement, an App Group and a physical iPhone.
2. **Shared storage for the kit only.** An App Group container for the kit and the extension's
   record, and a shared keychain group for the identity key. The app's own state does not move.
3. **The kit.** Minting, replacing, expiring and reading back, in the Rust core with tests for every
   sequence. Ships alone; nothing spends it yet.
4. **The extension.** The target, the short-lived node, one wake. The app registers for location
   pushes and uploads that token.
5. **Switch over.** Wake service to `apns-push-type: location`; remove the silent push path (it
   came back on 2026-12-20 as a second, slower clock that runs the app itself: `SilentWake.swift`); privacy
   policy, ARCHITECTURE, AGENTS.md and telemetry docs.

## Status (2026-12-20)

Phases 2 to 5 are written. Gate 0 was skipped: the entitlement was granted, and the first run on a
real iPhone is the full feature rather than a throwaway. Nothing here has run on a physical iPhone
yet, so the "to verify" table above is still open except for the entitlement.

What is tested without a phone: the kit (`tests/wake_kit.rs`), a publish from a kit over
iroh with a friend reading the result from the carrier (`tests/wake_publish.rs`), the wake service
(`wake/`), the build plugin, and a simulator build of the app with the extension embedded. The
simulator cannot deliver a location push.

### First run on an iPhone: what to look at

In order, each on the phone's `device.health` unless it says otherwise (`infra/otel/README.md`
has the full list). Open the app once after installing, with a friend paired and sharing on.

1. `wake.identity_share_status = 0` and `wake.ext_available = true`. Otherwise the build has no
   App Group: check the provisioning profiles.
2. `wake.push_registration_error` absent and `wake.push_token_age_ms` present. `not_always`
   means location is not set to Always; any other value is iOS refusing a token, which is what a
   missing `com.apple.developer.location.push` looks like.
3. `wake.kit_on_disk = true`, `wake.kit_recipients` at least 1, after the app goes to the
   background.
4. Send a push (the wake service's round, or one by hand with the same headers). A
   `wake.extension` span should arrive within a minute; `wake.ext_begun` moves on the next
   `device.health` even if the span never ships.
5. `wake.push` with `wake.outcome = published` and `wake.iroh_fetched` at least 1, and the friend's phone
   showing the new time. `memory.available_bytes` and `wake.wall_ms` on `wake.extension` answer
   the memory and time questions.
6. Then the hard cases, one at a time: phone locked; app swiped away; after a reboot before
   unlocking (`locked` is expected); Low Power Mode; a day without opening the app (the kit
   expires: `kit_expired`).

## Not covered

- A wake after the kit is used up or expired publishes nothing. The app mints a new kit the next
  time it runs.
- The extension does not re-arm fences or pull friends' updates in the first version.
- Android is untouched.
