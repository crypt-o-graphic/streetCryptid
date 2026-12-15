# ESP32-S3 repeater

The streetCryptid repeater as firmware for an ESP32-S3 with 8 MB PSRAM, on two boards (**Boards**,
below): the Seeed reTerminal E1002 and the LilyGO T-Dongle-S3 Plus. The node is
`trail-stash`'s, built with its `node` feature (the iroh stack with no HTTP), run as a
`Storage::MemoryRepeater` (`docs/social/REPEATERS.md` §5.1):

- the replica and the ciphertext live in PSRAM; a reboot refills them from the next phone that
  syncs, and never serves a location kept from before;
- `secret.key`, `roster.bin` and `namespaces.json` live on the `storage` LittleFS partition, in
  the Docker repeater's formats. **That partition is the repeater**: erasing it means offering
  friends a new one;
- Wi-Fi credentials and the name live in NVS.

## Boards

One image per board, chosen at build time (`src/board.rs`, a Cargo feature each);
`scripts/board.sh` puts each board's feature, ESP-IDF settings and flash layout together.

| Board                                  | Flash, PSRAM           | Screen                         | LED        | Setup button      |
| -------------------------------------- | ---------------------- | ------------------------------ | ---------- | ----------------- |
| Seeed reTerminal E1002 (tested)        | 32 MB quad, 8 MB octal | 7.3" Spectra 6 e-paper 800x480 | GPIO6      | green, on top (3) |
| LilyGO T-Dongle-S3 **Plus** (untested) | 16 MB quad, 8 MB octal | 0.96" ST7735 LCD 160x80        | APA102 RGB | BOOT (0)          |

Only the **Plus** T-Dongle-S3 works: the plain and Dual ones have no PSRAM. Its USB is the S3's
own (the console is USB-Serial-JTAG, no serial chip), and with 16 MB of flash its update slots are
7.25 MB, which only an image built for size fits (the `small` profile, quiet ESP-IDF logs; ~7.4
MB, against ~9.6 MB for the reTerminal's speed-first build). The release job fails rather than
publish one that has outgrown its slot.

**The screen** (`src/display`) says it is a streetCryptid repeater and what it is doing:

- **waiting for setup**: the streetCryptid logo in a phone, and a QR code
  (`https://streetcrypt.id/repeater/setup#id=<short id>`) that opens the app's Bluetooth setup and
  starts looking for this board; "Scan to set up" and the board's short id under it;
- **a phone has started setup**: "Continue on your phone", unchanged until setup is over (the app
  claims the board on its own once it is online);
- **online**: its name, a closed padlock once it has an owner (yellow "no owner yet" before), and
  how many people it carries and how many connections are open;
- **setup button held**: the whole screen red with how far the hold has gone (the dongle); at five
  seconds the board resets (below) and the screen draws the setup screen, which on the e-paper is
  the flash that says to let go, and the board restarts into setup once it has.

The reTerminal's e-paper takes ~20 s and a visible flash to redraw, so it redraws only when the
phase, name or owner changes, and for new counts at most every 15 minutes. Even then it refreshes
only the window that changed, and only that part flashes, with a whole-panel refresh every 20th
time to clear what windows leave behind (the windowed refresh of the reTerminal dashboard firmware,
which ran on this panel). It remembers across a restart what the panel shows, and draws nothing if
that is already right. A held button shows on its LED (fast blink). The dongle's LCD follows
everything at once, and its RGB LED adds colour: blue breathing for setup, cyan while the phone has
it, green online, red while held.

The dongle's screen settings come from LilyGO's own driver and have not been seen on a panel: if
the picture is shifted or mirrored, `GAP` and `MADCTL` in `src/display/lcd.rs` are what to change.

## Flash a release

**Experimental**, and only for the boards above (tested on the reTerminal E1002). Other ESP32-S3
boards, `R2` PSRAM, other ESP32 chips and octal-flash modules do not run it yet; the flasher checks
only the chip family, so pick the right board in it.

**From the browser:** <https://streetcrypt.id/repeater/esp32/> in Chrome or Edge on a computer,
with the board on USB. Pick the board, and it installs that board's image from the newest `esp32-v*` release (ESP Web Tools over Web Serial,
`website/site/repeater/esp32/`; the website fetches each release when it is cut). Erase a new
board when it asks; don't erase one that is already a repeater, or it loses its identity.

**Over USB with espflash**, no toolchain needed: take `streetcryptid-repeater-esp32-reterminal-e1002-<version>-full.bin`
from the newest [`esp32-v*` release](https://github.com/crypt-o-graphic/streetCryptid/releases?q=esp32-v), and:

```sh
cargo install espflash --locked     # or a prebuilt espflash
espflash write-bin 0x0 streetcryptid-repeater-esp32-reterminal-e1002-<version>-full.bin
espflash erase-region 0x1c10000 0x2000   # otadata: boot what was just written
```

On a T-Dongle-S3 Plus the file is `streetcryptid-repeater-esp32-t-dongle-s3-plus-<version>-full.bin`
and otadata is at `0xd000` (`espflash erase-region 0xd000 0x2000`). Plug it in with BOOT held if
espflash cannot find it.

From then on it updates itself (below). Then set it up from the app (**Setting it up**).

## Build and flash

```sh
cargo install espup ldproxy espflash --locked
espup install --targets esp32s3 --std
. ~/export-esp.sh
cd repeater/esp32
cargo run --release        # reTerminal E1002: builds, flashes over USB serial, opens the monitor
scripts/board.sh flash t-dongle-s3-plus   # the dongle: its feature, settings, layout and profile
```

The first build downloads ESP-IDF (v5.3, into `~/.espressif`) and takes a while.
`SC_REPEATER_RELAY_URLS` / `SC_REPEATER_RELAY_TOKEN` at build time compile in relay defaults, as
for the desktop repeaters; without them it uses iroh's public relays. `cargo run` flashes this
build's bootloader too, and erases `otadata` so the USB image is the one that boots.

**Boards flashed before updates existed** had one 12M `factory` slot. The table now has two
(`partitions.csv`); `nvs`, `phy_init` and `storage` kept their offsets, so one USB flash of a new
build moves a board across with its identity, Wi-Fi and claim intact.

## Updates

A released board updates itself from GitHub (`src/update.rs`). About once a day (first 20-30
minutes after boot, then every 22-26 hours, staggered across boards) it reads its board's `manifest-<board>.json` on
the [`esp32-latest`](https://github.com/crypt-o-graphic/streetCryptid/releases/tag/esp32-latest)
release, which names the newest `esp32-v*` image, its size and SHA-256, signed with the release
key. If that is newer than what it runs, it streams the image into its other app slot, checks
it against the signed hash, and reboots into it.

- **Signed, not locked.** The manifest is ed25519-signed by `release-repeater-esp32.yml` with the
  `ESP32_FIRMWARE_SIGNING_KEY` secret, and the board checks it against `PUBLIC_KEY` in
  `src/update.rs`; that keeps "can push code to every board" to the release job, not to anyone
  who can publish a GitHub release. Owners can still flash whatever they like over USB, and
  `update off` stops updates for good. A fork builds with `SC_UPDATE_MANIFEST_URL` and
  `SC_UPDATE_PUBLIC_KEY`.
- **Rolls back.** A new image boots on trial and is marked good once its repeater is up; a reboot
  before that (a crash, a failed start) brings the previous image back, and the board does not try
  that version again.
- **Developer builds** (no `SC_FIRMWARE_VERSION`) report `<version>-dev` and do not update until
  `update on`, so a release does not replace what is being worked on.
- A reboot empties the replica in PSRAM, as any restart does; the next phone that syncs refills it.

`update` on the console says what it runs and whether updates are on; `update on|off|now`.

## Setting it up

> **First time?** A new board needs no button: with no Wi-Fi saved it starts in setup on its own,
> so flash it, power it, and add it from the app (below). The **setup button** is for later: it
> **resets** the board, to set it up again or hand it to someone else, and **which button it is
> depends on the board**:
>
> | Board                   | Setup button                    |
> | ----------------------- | ------------------------------- |
> | Seeed reTerminal E1002  | the green button on top (GPIO3) |
> | LilyGO T-Dongle-S3 Plus | BOOT, its only button (GPIO0)   |
>
> `button <gpio>` on the serial console picks another (any free button to ground). Hold it for 5
> seconds (a screen turns red and counts the hold down) and the board **resets**: it forgets its
> owner, everyone it carried, its name and its Wi-Fi network, and reboots into setup. It keeps its
> identity, and that is how the reset reaches the owner: the next time their phone reaches the
> board, it finds it belongs to nobody and takes it off their repeaters, which their friends'
> phones and the owner's other repeaters then hear. Setting it up again from the owner's phone
> claims it back. `button` alone says which one it is using, and the board prints it at every
> boot (`Setup button: GPIO…`). Without a button, `reset` on the console does the same; `setup`
> reboots into setup keeping the network and the owner (to rename it, or see the QR code again).

From the phone, over Bluetooth LE (`src/setup.rs`, protocol in `repeater/protocol/src/setup.rs`):
in streetCryptid, **Settings → Repeaters → Add a repeater → New board over Bluetooth**. The app finds
the board, lets you name it (the name friends' apps show, kept in NVS and signed into its cert
from the first claim), lists the networks it can see, sends the password encrypted, waits for the board to come
online and claims it with the link the board hands back, as if its QR code had been scanned.

A board is in setup, and advertises as `streetCryptid <4 hex>`, while it has no Wi-Fi saved, while
its saved Wi-Fi does not answer (it keeps retrying that network every minute), or after its setup
button (above; `button` on the console, kept in NVS, or `SC_SETUP_BUTTON_GPIO` at build time for
the default, `-1` none) was held for 5 seconds, which resets it, or `setup` on the console. A board
asked into setup with a network still saved
waits 10 minutes before trying its saved network again, and never tries it while a phone is
connected. Setup ends once the board is claimed (as soon as the phone disconnects, at most a
minute later), when the phone says it is done with a claimed board, or 15 minutes after it opened; then the Bluetooth stack is torn down and its memory released
for good. A board that boots onto its saved network never starts Bluetooth at all, and releases its
reserved memory at boot.

The exchange is encrypted (X25519, AES-128-GCM) against anyone listening, but not authenticated:
there is no screen to compare a code on. Someone in Bluetooth range during the minutes a board is
in setup could stand in the middle; a claimed board never hands out a claim link.

## Console

In setup the serial console also asks for the Wi-Fi network and password (not echoed), and it
prints the claim link and its QR code while unclaimed — scan it with the owner's phone, as for any
repeater. Commands: `help`, `status` (identity, claim, heap), `name <name>`, `wifi` (forget the
network and reboot into setup), `setup` (reboot into setup, keeping the network and owner),
`reset` (as holding the button: forget the owner, everyone carried, the name and the network),
`button
[<gpio>|off|default]` (which GPIO is the setup button), `update [on|off|now]`, `release`,
`reboot`. For development: `bench [aes|kx|chacha]` (crypto on
this core; `chacha` crashes it, see below) and `prof <secs>` (a sampling profile of core 1, the
runtime, below).

Every 10 s the console prints a line like
`[300s] internal 210 KiB, psram 2003 KiB (min 1366), 1275 mutexes, lag 140 ms, 8 conns, 415 refused, tls 5+19 cached`
and the busiest FreeRTOS tasks' CPU share. `lag` is how late a 100 ms timer on the runtime ran:
how far behind its work the one runtime thread is.

## Profiling

`prof <secs>` switches the console to 921600 baud, then five times a second has core 0 send core 1
a cross-core interrupt that prints its backtrace (the task watchdog's own path). Read it at 921600
and symbolize the `Backtrace:` lines against the ELF with `xtensa-esp32s3-elf-addr2line -aifC`;
the first two frames are the interrupt.

A crash leaves a record for the next boot (`crashlog.rs`): the panic message, or the failed
allocation's size and call sites, printed as `Last run ended with: …` and sent as `reset.detail`
on `repeater.boot`. `crash oom|panic` tests it.

`heapprof on` starts a sampling heap profiler (`heapprof.rs`: one allocation in every 16 KiB
allocated is recorded with a 12-frame backtrace, its tables in PSRAM); `heapprof [n]` prints the
`n` call sites holding the most sampled live memory as `heapprof: <KiB> <count> | <pcs>`, ending
`heapprof: end`. Symbolize the pcs the same way. Each sample stands for about 16 KiB, so read
sites, not bytes, and compare dumps taken at the same load. Load comes from
`cargo run -p trail-stash --features live --release --example repeater_load -- <endpoint-id>
[clients] [docs] [seconds] [rejoin-secs]` on a desktop.

## Why it is built like this

- **Not a workspace member.** It needs Espressif's Rust fork (`channel = "esp"`) and build-std for
  `xtensa-esp32s3-espidf`, so it has its own `Cargo.lock` and repeats the root's
  `[patch.crates-io]`. Keep those patches in step with the root `Cargo.toml`.
- **`node`, not `live`.** reqwest's rustls pulls in aws-lc-rs, which does not build for Xtensa;
  iroh's own TLS is ring.
- **One current-thread runtime, its stack in PSRAM, pinned to core 1; flash IO on a `disk`
  thread.** ESP-IDF asserts when a task whose stack is in PSRAM touches flash, so every file the
  node writes goes through `trail_stash::disk` to a small thread with an internal-RAM stack.
  Internal RAM (~300 KiB) is for Wi-Fi, lwIP and DMA. Tokio's multi-thread runtime faulted in
  `worker::create`; not understood yet.
- **std mutexes get PSRAM semaphores** (`psram_sync.rs`, `-Wl,--wrap=pthread_mutex_init`).
  FreeRTOS allocates every semaphore from internal RAM, iroh and tokio make one per channel and
  connection, and internal RAM fell to 2 KiB under one phone's sync before this.
- **iroh's DNS is ours** (`dns.rs`): a UDP query to the nameserver lwIP holds at that moment, on
  the runtime. iroh's default reads `/etc/resolv.conf`; lwIP has no TXT lookup; and
  `spawn_blocking` + `getaddrinfo` tripped a tokio assertion.
- **AES-128-GCM only, in hardware** (`hwcrypto.rs`). QUIC packets and the relay's TLS records go
  through ESP-IDF's GCM on the S3's AES block (1.8 MB/s against ring's 0.35), checked against
  ring at boot. ring's ChaCha20-Poly1305 corrupts the heap on this target from its first seal,
  and TLS 1.3 lets the client's preference win, so it is never offered.
- **Relay certificate chains are verified once an hour, not once a connection**
  (`tls_cache.rs`). P-384 in ring's portable code was a third of the runtime's CPU, because
  iroh-relay starts every redial with an empty session cache.
- **Admission before the handshake.** A peer's first packet is refused (cheaply, before any key
  exchange) past 3 new handshakes a second, below 2 MiB of free PSRAM, or at 48 live
  connections. Without it, peers abandoned handshakes the saturated core had not finished and
  retried, and noq's connection-id table took all 8 MiB within two minutes while fewer than ten
  connections were ever open.
- **Quiet connections are closed when room runs short** (`StashNode::set_reaper`). iroh pings
  every connection to keep it alive, so one a peer is not using is never closed for idleness,
  and each holds ~80 KiB of PSRAM. On 2026-12-15 thirty-four peers held theirs open for hours,
  free PSRAM sat near 1 MiB, and admission refused about a thousand new ones, the owner's phone
  among them. Now, below 3 MiB free or past 24 connections, the connection with no stream data
  for longest (45 s at least) is closed every few seconds, before admission's 2 MiB floor is
  reached; a peer dials again when it has something to say. `status` lists open connections by
  protocol and how long the quietest have been idle.
- **noq-proto is vendored** (`third_party/noq-proto`, NOTICE). Its per-connection path tables were
  B-trees whose leaves reserve eleven entries for the one path a connection usually has, and it
  issued twelve connection ids per path, each a routing-table entry; on this target it issues
  four. Together about a third of the memory a connection cost here (~290 KiB to ~200 KiB).
- **esp-idf-svc and esp32-nimble are vendored** (`third_party/esp-idf-svc`,
  `third_party/esp32-nimble`, each with a NOTICE). Both releases assume a later ESP-IDF's NimBLE
  (a host-config field, a GATT flag width) and did not build against 5.3 with Bluetooth on; a cast
  and a cfg each, rather than moving the ESP-IDF that every soak so far ran on.
- **LittleFS, not FAT.** The book and roster save by renaming a temp file over the old one, which
  ESP-IDF's FAT refuses when the target exists.
- **SNTP before the node.** Relay TLS checks certificate validity, and claim windows are wall
  clock.
