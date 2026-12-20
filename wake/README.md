# The wake service

A timer that wakes iPhones. The app registers by default and its owner can switch it off. Every two
hours it sends each of them the same empty **location push**, through Apple. iOS starts the app's
Location Push Service Extension for it, which takes a fresh position and publishes it. Every six
hours it also sends each of them the same empty **silent push**, which runs the app itself for a
few seconds: the extension can publish and nothing else, and the app is what pulls friends, renews
tokens and gets itself unstuck.

Every location push is the same request: `apns-push-type: location`, `apns-priority: 10`, `apns-topic:
<bundle id>.location-query`, an expiry at the group's next round, and the body `{"aps":{}}`. It is
not a silent (background) push: there is no `content-available`, and it starts the extension
rather than the app. Apple's documentation gives each app a budget of location pushes per day
(about 360 at the time of writing); twelve a day is far inside it.

Every silent push is the same request too: `apns-push-type: background`, `apns-priority: 5`,
`apns-topic: <bundle id>`, the same expiry and the body `{"aps":{"content-available":1}}`. It
goes out half a period after the location push, in one period out of `WAKE_BACKGROUND_EVERY`.
Keep it rare: iOS rations silent pushes, delivers fewer to an app that is sent many, and never
delivers one to an app its owner force-quit.

It exists because iOS can leave a parked app stopped for days. It is separate from the trail stash on
purpose: the stash knows which trails changed, this knows push tokens, and no process knows both.

## What it knows

One encrypted file, `tokens.bin`: push tokens, each with which of the two pushes it is for and the
day it was last renewed, plus when each kind was last sent. A phone has two: the location push
token `CLLocationManager.startMonitoringLocationPushes` hands the app, and its ordinary push
token. They are separate rows and nothing records that two belong to one phone. It is never sent a trail, a friend, an endpoint id or an account,
and it does not log tokens or addresses.

- A token leaves the file when its owner switches the setting off, when Apple says it is dead, or
  after 30 days without a renewal. The app renews weekly.
- Apple's answers are read as follows. `410` (`Unregistered`): the token is dropped. `400`
  `BadDeviceToken` / `DeviceTokenNotForTopic`: dropped, but only in a round where Apple accepted
  some other push, because pointed at the wrong environment or bundle id it says this about every
  token. `400` `TopicDisallowed` / `BadTopic` / `MissingTopic` / `InvalidPushType`: the account or
  the configuration is wrong (the usual cause is an app id without the location push entitlement),
  every push fails, no token is dropped and the service logs an error each round
  (`misconfigured` in the `wake` line). `403`: the key was refused; same treatment
  (`unauthorized`). Anything else is retried next round.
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
- Wakes are not guaranteed. iOS delivers a location push only to an app with Always location
  authorization, and Apple may still drop some. Silent pushes are dropped more readily still.
- Above about 2,000 phones a phone's two tokens fall in different groups, so its two pushes are
  no longer half a period apart. Its two wakes are still unrelated rows here.

## Running it

| Variable                | Default                      | Purpose                                                               |
| ----------------------- | ---------------------------- | --------------------------------------------------------------------- |
| `WAKE_KEY`              | required                     | 64 hex characters: encrypts the file and places tokens in groups.     |
| `WAKE_PSK`              | none                         | Bearer key the app sends. It ships in the app, so it only stops junk. |
| `APNS_KEY`              | required                     | Contents of the `.p8` key from Apple. Location pushes need this kind. |
| `APNS_KEY_ID`           | required                     | That key's id.                                                        |
| `APNS_TEAM_ID`          | required                     | The Apple team id.                                                    |
| `APNS_TOPIC`            | required                     | The app's bundle id. The service adds `.location-query` itself.       |
| `APNS_URL`              | `https://api.push.apple.com` | Development builds need `https://api.sandbox.push.apple.com`.         |
| `WAKE_PERIOD_MINUTES`   | `120`                        | Clamped to 30 minutes – 24 hours.                                     |
| `WAKE_BACKGROUND_EVERY` | `3`                          | A silent push in one period out of this many. `0` sends none.         |
| `WAKE_DATA_DIR`         | `/var/lib/wake`              | Where `tokens.bin` lives.                                             |
| `PORT`                  | `8788`                       | HTTP, behind your TLS proxy. Turn off access logs there.              |

`PUT /v1/token` takes `{"token":"<hex>","kind":"location"}` or `"kind":"background"` (`location`
if left out); `POST /v1/token/remove` takes `{"token":"<hex>"}`. `GET /healthz` is open.

### First deployment

1. Apple developer portal → Keys: create a key with **Apple Push Notifications service**, for
   production. Download the `.p8`; Apple offers it once.
2. Apple developer portal → Identifiers → the app: enable **Push Notifications** and **Location
   Push Service Extension** (Apple grants the second on request), and **App Groups** with
   `group.<bundle id>`. Register a second identifier, `<bundle id>.LocationPush`, for the
   extension, with the same App Group. Then regenerate the provisioning profiles
   (`bunx eas-cli credentials -p ios`). The app declares all of these
   (`plugins/withLocationPushExtension.js`), so **no iOS build signs until this is done**.
   Which answer Apple gives for a push to an app without the location push entitlement has not
   been observed; the service treats every topic refusal as a configuration error.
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
