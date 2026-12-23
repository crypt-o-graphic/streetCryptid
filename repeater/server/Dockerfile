# syntax=docker/dockerfile:1

# --- build stage ---------------------------------------------------------
# One image, two jobs: the hosted stash (no TRAIL_STASH_DATA_DIR, everything in memory) and the
# self-hosted Docker repeater (TRAIL_STASH_DATA_DIR on a volume; see README "Run a repeater in
# Docker"). Published as ghcr.io/crypt-o-graphic/streetcryptid-repeater, and as trail-stash, the
# name production still pulls. Do NOT set TRAIL_STASH_DATA_DIR here: it would turn the stash into a
# repeater.
#
# Builds the `trail-stash` binary with the `live` feature (the full iroh stack) plus `otel`
# (developer telemetry — compiled in but dormant until OTEL_EXPORTER_OTLP_ENDPOINT is set; see
# src/telemetry.rs). The first build is slow (iroh + deps); BuildKit cache mounts keep re-builds
# fast.
#
# The build context is the REPOSITORY ROOT (`docker build -f repeater/server/Dockerfile .`): the
# server is a member of the root Cargo workspace, which shares one lockfile and the patched noq
# (third_party/noq) with the phone. The root `.dockerignore` is an allowlist of the workspace's
# crates and nothing else (no node_modules, no target/). The toolchain is the workspace's
# (rust-toolchain.toml), pinned here by tag rather than read from that file.
FROM rust:1.97.0-slim-bookworm AS build
WORKDIR /src

# Native toolchain the iroh/rustls dependency tree needs to compile from source. If a build ever
# fails on a missing tool, it is almost always one of these.
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential cmake perl pkg-config protobuf-compiler \
    && rm -rf /var/lib/apt/lists/*

COPY . .

# `server-release` is Cargo's default release profile (opt-level 3, no LTO); the workspace's own
# `release` is the phone's size-optimized one. See /Cargo.toml.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --locked --profile server-release -p trail-stash --features live,otel --bin trail-stash \
    && cp target/server-release/trail-stash /trail-stash

# The repeater's data directory, owned by `nonroot` (65532): a named volume mounted here starts
# with this ownership, so the repeater can write its identity and roster without a chown. The
# runtime image has no shell to make it with.
RUN mkdir -p /out/var/lib/repeater

# --- runtime stage -------------------------------------------------------
# distroless "cc" (glibc + libgcc, no shell/pkg manager) — matches the default gnu target the
# binary is linked against, minimal attack surface, non-root.
FROM gcr.io/distroless/cc-debian12:nonroot AS runtime

# OCI provenance for local/manual builds. CI (docker/metadata-action) injects source+revision on top.
LABEL org.opencontainers.image.title="streetcryptid-repeater" \
      org.opencontainers.image.description="streetCryptid repeater and hosted stash: a ciphertext-blind iroh-docs replica that carries friends' encrypted trails" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later" \
      org.opencontainers.image.source="https://github.com/crypt-o-graphic/streetCryptid"

COPY --from=build /trail-stash /trail-stash
COPY --from=build --chown=65532:65532 /out/var/lib/repeater /var/lib/repeater

USER nonroot:nonroot

ENV PORT=8787
# Control API (HTTP). iroh's QUIC/relay traffic uses UDP on dynamically chosen ports and works
# through the relay without inbound exposure; publish a UDP port only if you want direct dialing.
EXPOSE 8787/tcp

ENTRYPOINT ["/trail-stash"]
