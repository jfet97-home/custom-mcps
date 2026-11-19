FROM rust:1-bookworm@sha256:ade39a710ef85f3506cffcfec3e8a24ba090badef1dff2fb798f71d878833fea AS local-build

ADD --checksum=sha256:67d9ea55f23b8f68deccfa7a6f99c2745bdb5af0dfed3099863160cfa9b70057 \
    https://github.com/firecrawl/firecrawl/archive/78054d10314547b23459cfadb30eccdb779b7ff4.tar.gz /tmp/firecrawl.tar.gz
WORKDIR /source
RUN tar -xzf /tmp/firecrawl.tar.gz --strip-components=1
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    cargo build --release --locked --manifest-path apps/local/Cargo.toml

FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c

ARG VCS_REF=unknown
LABEL org.opencontainers.image.revision=$VCS_REF \
    org.opencontainers.image.version="firecrawl-local-0.1.1-mcp-3.41.0"

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates chromium \
    && apt-get clean

ENV NODE_ENV=production HOME=/tmp
WORKDIR /opt/firecrawl
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit
COPY --from=local-build /source/apps/local/target/release/firecrawl-local /usr/local/bin/firecrawl-local
COPY --from=local-build /source/LICENSE /opt/firecrawl/FIRECRAWL-LICENSE
COPY start.sh ./

USER node
CMD ["bash", "/opt/firecrawl/start.sh"]
