# The wake service

A timer that wakes iPhones. The app registers by default and its owner can switch it off. Every two hours it sends each of them the same empty silent
push, through Apple. The app then takes a fresh position, publishes it and pulls friends' updates
(`modules/iroh-location/ios/PushWake.swift`).

It exists because iOS can leave a parked app stopped for days. It is separate from the trail stash on
purpose: the stash knows which trails changed, this knows push tokens, and no process knows both.

## What it knows

One encrypted file, `tokens.bin`: each phone's push token and the day it was last renewed, plus when
each wake group was last sent to. It is never sent a trail, a friend, an endpoint id or an account,
and it does not log tokens or addresses.

- A token leaves the file when its owner switches the setting off, when Apple says it is dead, or
  after 30 days without a renewal. The app renews weekly.
- The file is encrypted with `WAKE_KEY`, which lives in the cluster secret and not on the volume. A
  wrong key stops the service; it never starts over with an empty list.
- Tokens cannot be stored only as hashes: Apple needs the real one to deliver to.

## What a push reveals

Nothing starts a wake except the clock. There is no endpoint that sends one.

Phones are split into groups by a keyed hash of the token, and a whole group is woken together in
shuffled order. Nothing else goes into the choice: not address, time zone, language, sign-up time or
who is friends with whom, so people in one place are spread across groups by chance. Membership is
fixed, because reshuffling would let someone watching many rounds narrow a person down. There is one
group until about 2,000 phones are registered, then groups split in half as they grow and never drop
below about 1,000.

Limits worth being honest about:

- The crowd is only as big as the number of phones registered. With fifteen phones it is fifteen.
- Apple knows which phones it delivers to, and when.
- Grouping protects against someone reading logs or watching from outside. Whoever runs this service
  **and** the stash could change the code to push one phone and see who then connects.
- Wakes are not guaranteed. iOS drops some, and delivers none to an app its owner force-quit.

## Running it

| Variable              | Default                      | Purpose                                                               |
| --------------------- | ---------------------------- | --------------------------------------------------------------------- |
| `WAKE_KEY`            | required                     | 64 hex characters: encrypts the file and places tokens in groups.     |
| `WAKE_PSK`            | none                         | Bearer key the app sends. It ships in the app, so it only stops junk. |
| `APNS_KEY`            | required                     | Contents of the `.p8` key from Apple.                                 |
| `APNS_KEY_ID`         | required                     | That key's id.                                                        |
| `APNS_TEAM_ID`        | required                     | The Apple team id.                                                    |
| `APNS_TOPIC`          | required                     | The app's bundle id.                                                  |
| `APNS_URL`            | `https://api.push.apple.com` | Development builds need `https://api.sandbox.push.apple.com`.         |
| `WAKE_PERIOD_MINUTES` | `120`                        | Clamped to 30 minutes – 24 hours.                                     |
| `WAKE_DATA_DIR`       | `/var/lib/wake`              | Where `tokens.bin` lives.                                             |
| `PORT`                | `8788`                       | HTTP, behind your TLS proxy. Turn off access logs there.              |

`PUT /v1/token` and `POST /v1/token/remove` both take `{"token":"<hex>"}`. `GET /healthz` is open.

### First deployment

1. Apple developer portal → Keys: create a key with **Apple Push Notifications service**, for
   production. Download the `.p8`; Apple offers it once.
2. Apple developer portal → Identifiers → the app: enable **Push Notifications**, then regenerate the
   provisioning profiles (`bunx eas-cli credentials -p ios`). The app declares the push
   entitlement, so **no iOS build signs until this is done**.
3. Create the secret:

   ```bash
   kubectl create secret generic streetcryptid-wake \
     --from-literal=WAKE_KEY="$(openssl rand -hex 32)" \
     --from-literal=WAKE_PSK="$(openssl rand -hex 32)" \
     --from-literal=APNS_TEAM_ID=<team id> \
     --from-literal=APNS_KEY_ID=<key id> \
     --from-file=APNS_KEY=<path to the .p8>
   ```

4. Install the chart (`oci://ghcr.io/crypt-o-graphic/charts/streetcryptid-wake`) with
   `existingSecret: streetcryptid-wake`, and route a TLS host to it.
5. Set `EXPO_PUBLIC_WAKE_URL` and `EXPO_PUBLIC_WAKE_PSK` in the EAS **production** environment and
   ship a build. Without the URL the app has no setting for this.

Keep it at one replica. Two would each send every round.

Every push to main that touches `wake/` publishes the image and chart
(`.github/workflows/release-wake.yml`), like the website: there are no tags.
