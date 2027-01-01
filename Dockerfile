# syntax=docker/dockerfile:1
#
# Photo Commander as a server for a NAS: the Angular frontend and the windowless Rust server in one
# image – no Tauri, no WebKit, one process (docs/architecture.md A3, A39).
#
#   docker build -t photo-commander .
#   docker run -p 8080:8080 -v /path/to/photos:/photos:ro -v /path/to/appdata:/config photo-commander
#
# Settings: docs/server.md. Unraid: docs/unraid.md.

# --- 1. the frontend: the same build as in the desktop app ----------------------------------
FROM node:24-trixie-slim AS web
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /src
# pnpm in the version of package.json ("packageManager")
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile
COPY angular.json tsconfig.json tsconfig.app.json ./
COPY public ./public
COPY src ./src
# browsers that take gzip get the `.gz` next to a file – the server compresses nothing at run time
RUN pnpm build \
 && mv dist/*/browser /web \
 && find /web -type f \
      \( -name '*.js' -o -name '*.css' -o -name '*.html' -o -name '*.svg' -o -name '*.json' \) \
      -exec gzip -9 -k {} +

# --- 2. the server: pc_lib without its `desktop` feature ------------------------------------
# Pure Rust, the copied image decoders (src-tauri/vendor) included: no C or C++ sources to compile.
FROM rust:1-slim-trixie AS server
ARG TARGETARCH
WORKDIR /src/src-tauri
COPY src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/build.rs ./
COPY src-tauri/vendor ./vendor
COPY src-tauri/src ./src
COPY src-tauri/server ./server
COPY src-tauri/mcp ./mcp
COPY docs/schemas /src/docs/schemas
ENV CARGO_PROFILE_RELEASE_STRIP=symbols
RUN --mount=type=cache,id=pc-registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=pc-target-${TARGETARCH},target=/src/src-tauri/target,sharing=locked \
    cargo build --release --locked -p photo-commander-server \
 && cp target/release/photo-commander-server /photo-commander-server

# --- 3. the image ---------------------------------------------------------------------------
FROM debian:trixie-slim
ARG VERSION=dev
LABEL org.opencontainers.image.title="Photo Commander" \
      org.opencontainers.image.description="Read-only photo viewer for folders of JPEG, HEIC, camera RAW and more – the server for a NAS" \
      org.opencontainers.image.source="https://github.com/krocon/photo-commander" \
      org.opencontainers.image.url="https://github.com/krocon/photo-commander" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}"
COPY --from=server /photo-commander-server /usr/local/bin/photo-commander-server
COPY --from=web /web /app/web
COPY --chmod=755 docker/entrypoint.sh /usr/local/bin/entrypoint.sh
# the licences of everything inside
COPY LICENSE THIRD-PARTY-NOTICES.txt /app/
# /config: settings and the cache – map it, or it is gone with the container.
# /photos: the photos; map them read-only, nothing is ever written there.
RUN mkdir -p /config /photos
ENV PC_CONFIG_DIR=/config \
    PC_PHOTOS_ROOTS=/photos \
    PC_BIND=0.0.0.0 \
    PC_PORT=8080 \
    PC_WEB_DIR=/app/web \
    PUID=99 \
    PGID=100 \
    UMASK=022
EXPOSE 8080
# checked every 2 s until the server is up, then every 30 s
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --start-interval=2s --retries=3 \
  CMD ["/usr/local/bin/photo-commander-server", "--healthcheck"]
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
