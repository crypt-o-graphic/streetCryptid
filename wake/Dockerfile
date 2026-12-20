# syntax=docker/dockerfile:1

# The wake service (README.md). The build context is the REPOSITORY ROOT, because the crate is a
# member of the root Cargo workspace: `docker build -f wake/Dockerfile .`
FROM rust:1.97.0-slim-bookworm AS build
WORKDIR /src
RUN apt-get update && apt-get install -y --no-install-recommends build-essential cmake perl pkg-config \
    && rm -rf /var/lib/apt/lists/*
COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --locked --profile server-release -p streetcryptid-wake \
    && cp target/server-release/streetcryptid-wake /streetcryptid-wake
# Owned by `nonroot`, so a volume mounted here can be written without a chown.
RUN mkdir -p /out/var/lib/wake

FROM gcr.io/distroless/cc-debian12:nonroot
LABEL org.opencontainers.image.title="streetcryptid-wake" \
      org.opencontainers.image.description="Wakes registered streetCryptid iPhones with identical empty location pushes on a timer" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later" \
      org.opencontainers.image.source="https://github.com/crypt-o-graphic/streetCryptid"
COPY --from=build /streetcryptid-wake /streetcryptid-wake
COPY --from=build --chown=65532:65532 /out/var/lib/wake /var/lib/wake
USER nonroot:nonroot
EXPOSE 8788/tcp
ENTRYPOINT ["/streetcryptid-wake"]
