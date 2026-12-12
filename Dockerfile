# syntax=docker/dockerfile:1

# -----------------------------------------------------------------------------
# Stage 1: Build a fully static musl binary (includes embedded Web UI)
# -----------------------------------------------------------------------------
FROM rust:1-alpine@sha256:5c7584b1eeb97b488e5124358520a0d1b00925a0a54c53b00d1175b1947430ef AS builder

WORKDIR /app

# musl-dev & gcc are required for compiling bundled rusqlite statically
RUN --mount=type=cache,target=/etc/apk/cache,sharing=locked \
    apk add musl-dev gcc

# Cache Cargo dependencies first
COPY Cargo.toml Cargo.lock ./
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    mkdir -p src \
    && printf 'pub fn _stub() {}\n' > src/lib.rs \
    && printf 'fn main() {}\n' > src/main.rs \
    && cargo build --release --locked \
    && rm -rf src

# Build the actual binary (src/ui/index.html is embedded via include_str!)
COPY src ./src
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    touch src/lib.rs src/main.rs \
    && cargo build --release --locked

# Prepare empty writable directories for non-root runtime user (65532:65532)
RUN mkdir -p /rootfs/data /rootfs/media \
    && chown -R 65532:65532 /rootfs

# -----------------------------------------------------------------------------
# Stage 2: Empty scratch image containing only the static binary & data dirs
# -----------------------------------------------------------------------------
FROM scratch AS runtime

LABEL org.opencontainers.image.title="lumina-media" \
      org.opencontainers.image.description="Self-hosted Google Photos-like media server with embedded Web UI" \
      org.opencontainers.image.source="https://github.com/nitin-chauhan66/Media-server" \
      org.opencontainers.image.version="0.1.4"

COPY --link --from=builder --chown=65532:65532 /rootfs/data /data
COPY --link --from=builder --chown=65532:65532 /rootfs/media /media
COPY --link --from=builder /app/target/release/lumina-media /lumina-media

ENV LUMINA_HOST=0.0.0.0 \
    LUMINA_PORT=8181 \
    LUMINA_DATA_DIR=/data \
    LUMINA_MEDIA_DIR=/media \
    RUST_LOG=info

EXPOSE 8181
VOLUME ["/data", "/media"]

USER 65532:65532

ENTRYPOINT ["/lumina-media"]
