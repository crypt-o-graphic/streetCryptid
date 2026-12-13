# ESP32-S3 repeater

The streetCryptid repeater as firmware for an ESP32-S3 with 8 MB PSRAM. First board: the Seeed
reTerminal E1002 (ESP32-S3R8, 32 MB flash, CH340 serial; its e-paper is not used). The node is
`trail-stash`'s, built with its `node` feature (the iroh stack with no HTTP), run as a
`Storage::MemoryRepeater` (`docs/social/REPEATERS.md` §5.1):

- the replica and the ciphertext live in PSRAM; a reboot refills them from the next phone that
  syncs, and never serves a location kept from before;
- `secret.key`, `roster.bin` and `namespaces.json` live on the `storage` LittleFS partition, in
  the Docker repeater's formats. **That partition is the repeater**: erasing it means offering
  friends a new one;
- Wi-Fi credentials and the name live in NVS.

## Build and flash

```sh
cargo install espup ldproxy espflash --locked
espup install --targets esp32s3 --std
. ~/export-esp.sh
cd repeater/esp32
cargo run --release        # builds, flashes over USB serial, opens the monitor
```

The first build downloads ESP-IDF (v5.3, into `~/.espressif`) and takes a while.
`SC_REPEATER_RELAY_URLS` / `SC_REPEATER_RELAY_TOKEN` at build time compile in relay defaults, as
for the desktop repeaters; without them it uses iroh's public relays.

## Console

On first boot the serial console asks for the Wi-Fi network and password (not echoed), then
prints the claim link and its QR code while unclaimed — scan it with the owner's phone, as for any
repeater. Commands: `help`, `status` (identity, claim, heap), `name <name>`, `wifi` (forget the
network and ask again), `release`, `reboot`.

## Why it is built like this

- **Not a workspace member.** It needs Espressif's Rust fork (`channel = "esp"`) and build-std for
  `xtensa-esp32s3-espidf`, so it has its own `Cargo.lock` and repeats the root's
  `[patch.crates-io]`. Keep those patches in step with the root `Cargo.toml`.
- **`node`, not `live`.** reqwest's rustls pulls in aws-lc-rs, which does not build for Xtensa;
  iroh's own TLS is ring.
- **One current-thread runtime on an internal-RAM stack.** ESP-IDF asserts when a task whose stack
  is in PSRAM writes flash, and the grant book and roster are saved from inside async calls.
- **LittleFS, not FAT.** The book and roster save by renaming a temp file over the old one, which
  ESP-IDF's FAT refuses when the target exists.
- **SNTP before the node.** Relay TLS checks certificate validity, and claim windows are wall
  clock.
