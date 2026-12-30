# Permissions page

The words on the first-launch permissions page (`PermissionJourneyScreen`). Edit them here, then
run `just copy` to regenerate `permissions.ts`, which is what the app reads. `just check` (the
jest run) fails if this file and `permissions.ts` disagree, so a forgotten regenerate cannot ship.

How this file is read:

- `## page` is the page itself; every other `## <id>` is one permission, by its step id. The
  sections can be in any order, but every step needs one.
- `### <field>` starts a field. Its text runs to the next heading. Lines within a paragraph are
  joined with spaces; a blank line starts a new paragraph.
- `### card: <LABEL> (amber|green)` adds a card under the open row, in the order written. The
  colour is the label's.
- `### card: <LABEL> (amber, footprints switch)` puts the Footprints on/off switch on the card.
- `### waiting` is what the row says after an iPhone has been asked and hasn’t told us the answer. It
  is read both behind the question and once it has closed, so write it to make sense in both.
- `### note` is the line under the cards. `### note-ios`, `### note-android` and `### note-web`
  replace it on that platform; a platform with neither shows no note.
- **Leave a field empty, or delete it, and the app leaves that text out.** A card with no text is
  dropped. Only `name` and `action` on a step, and everything in `page` but the `subtitle`, have to
  have text; `just copy` names any of those you emptied.
- Text is used exactly as written, so type curly quotes and apostrophes (’ “ ”) as you want them
  shown. The one piece of Markdown that works is a link, `[words](https://…)`, in the paragraphs.
  HTML comments are ignored, so leave notes in those.

<!--
The open `location` row IS the background-location disclosure Google Play requires before the OS
prompt, and the store declaration's video records it (docs/play-store/record-location-disclosure-video.md).
Changing its title, its two cards (the Footprints switch included) or its action means re-recording
that video and re-checking the declaration. The web drivers (store-shots, map-bench, island-preview)
also find the button by the text "Turn on location".
-->

## page

### title

Permissions

### title-single

One permission

### subtitle

Here’s what streetCryptid needs, and why. It works best with everything on, but you can say no to
any of it and change your mind later in Settings.

### continue

<!-- The button on iOS, where no step can be declined; elsewhere each step's own `action`. -->

Continue

### not-now

Not now

### rail-ok

<!-- The short label on the side rail in landscape. -->

OK

### open-settings

<!-- Under Continue, once an iPhone has been asked and hasn't said yes. -->

Open Settings

### rail-settings

<!-- The same, on the side rail. Eight letters fit. -->

Settings

### allowed

ALLOWED

### refused

NOT ALLOWED

### asked

<!-- iOS doesn't tell the app what was chosen for Bluetooth and local network, only that it asked. -->

ASKED

### declined

NOT NOW

### skipped

SKIPPED

## location

### name

Location

### title

Location

### lede

streetCryptid uses your location while the app is closed or in the background.

### card: FRIEND LOCATION SHARING (green)

Only friends you’ve paired with can see your location, even while the app is in the background.

### card: FOOTPRINTS (amber, footprints switch)

Your own map colors in as you go. To mark the places you’ve been, the app needs your location in the
background. This stays on your phone.

### waiting

Choose “Allow While Using App.” If your phone didn’t ask, you can turn location on in
Settings.

### note-ios

Next, your phone will ask about location. Choose “Allow While Using App.” “Allow Once” ends when you
leave the app, and your phone can’t offer “Always Allow” after it.

### note

Next, your phone will ask to allow location access.

### action

Turn on location

## background-location

### name

Location all the time

### title

Allow all the time

### lede

Most of your walking happens while the app is closed. Background access lets it keep up.

### waiting

Choose “Change to Always Allow.” If your phone didn’t ask, open Settings, tap Location and choose
“Always.” To go on without it, tap Continue.

### note-ios

Next, your phone will ask one more time. Choose “Change to Always Allow.” With “Keep Only While
Using,” you vanish from your friends’ maps whenever the app is closed.

Every so often your phone asks again and shows a map of where the app used your location. Choose
“Always Allow” then, too.

### note-android

We’ll open your phone settings. Choose “Allow all the time,” then come back.

### action

Allow all the time

## bluetooth

### name

Bluetooth

### title

Bluetooth for pairing

### lede

Pair your phones by shaking them next to each other. It all happens over Bluetooth.

### note-android

Android calls this “Nearby devices.”

### waiting

Choose “Allow” to pair by shaking phones. If you already answered, tap Continue.

### note-ios

Next, your phone will ask to allow Bluetooth.

### action

Allow Bluetooth

## local-network

### name

Local network

### title

Phones on your Wi-Fi

### lede

When a friend is on the same Wi-Fi, your phones can talk directly, so fewer updates go missing and
less goes over the internet.

### card: THE SHORT WAY ROUND (green)

### waiting

Choose “Allow” to reach friends on your Wi-Fi. If you already answered, tap Continue.

### note-ios

Next, your phone will ask to find and connect to devices on your local network.

### action

Allow local network

## notifications

### name

Notifications

### title

A notification while sharing

### lede

Android requires a notification while streetCryptid uses your location in the background.

### card: ALWAYS VISIBLE (amber)

It stays up for as long as sharing is on, so you can always tell.

### action

Allow notifications

## motion

### name

Physical activity

### title

Turn GPS off when you stop

### lede

Your phone can tell when you are walking, driving or sitting still. streetCryptid uses that to
switch GPS off while you stay put and back on when you move, which saves battery and data.

### card: STAYS ON YOUR PHONE (green)

Only "moving" or "still" is used, to decide when to run GPS. It is never shared or sent anywhere.

### note

If you skip it, streetCryptid notices a stop more slowly and keeps GPS on a little longer.

### action

Allow physical activity

## battery

### name

Battery

### title

Keep sharing when the app is closed

### lede

To keep sharing when the app is closed, set battery use to Unrestricted.

### note

You can change this anytime in Settings → Apps → streetCryptid → Battery. If you skip it, we’ll
notify you whenever sharing stops so you can turn it back on.

### action

Allow unrestricted battery
