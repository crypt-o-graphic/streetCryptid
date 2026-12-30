# streetCryptid Privacy Policy

**Effective date:** 2026-12-30
**Contact:** mail.junephilip@gmail.com

## The short version

streetCryptid lets you share your live location with friends you have
personally paired with. Your location is **end-to-end encrypted**: it is sealed
on your device and can only be opened by the friends you share it with.

- **We cannot see your location.** streetCryptid does not run any central
  service that can read your data. The servers that help deliver it are ones
  **you choose and configure**, and they only ever handle encrypted data they
  cannot read.
- **No accounts.** There is no sign-up, no email, no username. Friends are added
  by tapping phones together or exchanging a pairing code.
- **No advertising, no tracking, no data brokers, no analytics SDKs.** We do not
  sell or share your data, and we do not build a profile of you.

The app _does_ collect and transmit your location — that is its core function.
This policy explains exactly how.

## What data the app handles

### Location

When you enable sharing, the app reads your device location (including in the
background, if you allow it) and shares it with the friends you have paired with.

- Location is **end-to-end encrypted** before it leaves your device.
- It is stored **locally on your device** (in an on-device database) so you can
  see recent activity and "trails."
- To reach a friend, encrypted location updates travel peer-to-peer directly
  between devices when possible. When a direct connection isn't available, they
  may pass through a **relay server** as encrypted transit only. The relay
  server is one **you configure when you set up the app** — it may be run by
  you, by a community you belong to, or by a provider you choose. Whoever runs
  it, it cannot read your location; it only forwards sealed data.
- If you opt in to offline delivery, encrypted updates may also be held by a
  **"stash" server** so friends can receive them even when you are both never
  online at the same time. Like the relay, the stash is a server **you
  configure**, and it is _ciphertext-blind_: it stores and forwards only
  already-encrypted data and can never decrypt it. Using a stash is optional and
  off unless you turn it on.

### Opening directions

When you tap **Navigate** on a friend's map details, streetCryptid passes their last known
coordinates to an external maps app or website. It does not include their handle, cryptographic
identifiers, trail, or your own location. This handoff happens only when you request it, not
when you view a friend. The coordinates are readable by that map provider and are subject to
its privacy policy, outside streetCryptid's encrypted sharing.

The app tries the system navigation handler on iOS and the default map app or app chooser on
Android. If unavailable, it opens Apple Maps directions on iOS or Google Maps directions on
Android. The web app opens Google Maps directions.

### Push notification token

On iPhone, **Allow phone to wake and sync** is **on by default** while you use our own stash server
and share your location in the background. You can turn it off at any time in Settings → Repeaters.
While it is on, the app sends two push tokens Apple issues for your device to a wake service we run.
With one, the service sends every registered phone the same empty push every couple of hours; a
small part of the app then checks your position once and shares it with your friends as usual. That
one needs location access set to Always. With the other, a few times a day, it sends every
registered phone the same empty silent push, which lets the app itself run briefly to check your
position, fetch your friends' positions and prepare for the next wakes. You see no notification
and need not allow any.

The wake service stores your tokens encrypted, each with the date it was last renewed, and nothing else
about you: not your location, your friends, your streetCryptid identifiers or your network address.
It does not record that the two tokens belong to the same phone. It is separate from the stash
server, which never receives a token. Pushes go out on a timer to
whole groups of phones at once, never because of something you or a friend did.

A push token is a device-specific identifier. We use them only to wake your phone and never log them, but
our service has to be able to read them to send a push. Bad actors could get data about you in
adversarial network conditions: someone able to watch network traffic, or who broke into our
servers, could try to match the times phones are woken with the times they connect. They still could
not read your location, which stays end-to-end encrypted.

Apple can connect a push token to the device it belongs to, and sees when pushes are delivered.
Because we operate both servers, you are trusting us not to combine them: a push sent to one phone
on purpose could reveal which encrypted trail on the stash belongs to it. Our service has no way to
do that, but turn the setting off if you would rather not rely on it.

### Cryptographic identifiers

Pairing and encryption use cryptographic node identifiers generated on your
device. These are used to route encrypted data to the right peers. They are not
tied to your real-world identity.

### What we do NOT collect

We do not collect your name, email address, phone number, contacts, photos,
advertising identifiers, or any analytics/usage telemetry.

## Third parties

streetCryptid does not use third-party analytics, advertising, or tracking SDKs.
Data reaches the following parties only as described above:

- **Your paired friends** — the only parties who can decrypt your location.
- **The relay and stash servers you configure** — handle only encrypted data and
  routing metadata (such as network addresses and node identifiers); they cannot
  read your location. Because you choose these servers, their operators are
  responsible for any metadata they observe, under their own policies. If you run
  your own, no third party is involved at all.
- **Apple (APNs)** — unless you turn off **Allow phone to wake and sync**, delivers the wake
  pushes, per its own privacy policy.
- **The maps provider you open with Navigate** — receives the destination coordinates
  for that request, as described under "Opening directions."

## Data retention and deletion

- Location and trails stored on your device remain until you delete them or
  uninstall the app.
- Unpairing a friend stops sharing with them.
- Turning off **Allow phone to wake and sync** deletes your push tokens from the wake service. Each
  is also deleted when Apple reports it no longer works, or after 30 days without a renewal from
  the app.
- Uninstalling the app removes all locally stored data from your device.
- **Footprints** marks the places you have been on your own map. The record stays on
  your device. You can turn it off when you set up the app or at any time in Settings → App &
  Data. While it is off no new places are added to it, and places you visit in the meantime are
  not added later. What was already recorded is hidden, not deleted.
- You can export the hexes you have explored to a file from Settings, and
  restore that file on another device. The file contains only the identifiers of
  hexes you have visited — no times, no route, and nothing about anyone else —
  and it goes wherever you send it through your device's share sheet. Nothing
  about it is sent to us.

## Children

streetCryptid is not directed to children under 13 (or the equivalent minimum
age in your jurisdiction) and we do not knowingly collect data from them.

## Your choices

You control location and notification permissions through your device settings,
and you choose who to pair with. You can revoke any permission at any time; the
relevant features simply stop working.

## Changes to this policy

We may update this policy. Material changes will be reflected here with a new
effective date.

## Contact

Questions? Email **mail.junephilip@gmail.com**.
