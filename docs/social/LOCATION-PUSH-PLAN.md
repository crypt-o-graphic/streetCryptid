# Plan: wake a parked iPhone with a Location Push Service Extension

Status: revision 2, 2026-12-19. The kit (phase 3) is built in the Rust core, with nothing minting
or spending it yet; the rest is a proposal. It replaces the timed silent push
(`PushWake.swift`, PR 261) once it works.

## The goal

A timed push starts a small extension. The extension takes one fresh position and publishes it the
way the app does: sealed for each friend, written to our trail namespace, sent to the stash and
synced over iroh to repeaters and friends.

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
- The entry and its delivery: the same iroh-docs code and the same stash batch call, run by a small
  short-lived node in the extension with an in-memory copy of our own namespace.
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
5. **Switch over.** Wake service to `apns-push-type: location`; remove the silent push path; privacy
   policy, ARCHITECTURE, AGENTS.md and telemetry docs.

## Not covered

- A wake after the kit is used up or expired publishes nothing. The app mints a new kit the next
  time it runs.
- The extension does not re-arm fences or pull friends' updates in the first version.
- Android is untouched.
