# Firecrawl Local MCP

One container runs Firecrawl Local 0.1.1, the official `firecrawl-mcp` 3.41.0
server, and Chromium. MCPX connects to `http://firecrawl-mcp:9013/mcp` on the
existing `lunar-mcpx_default` Docker network. No host ports or files are exposed.

`FIRECRAWL_CLOUD=off` keeps processing local. Scrape, map, crawl and batch scrape
are supported. The official MCP also lists cloud tools; these cannot run against
this service. Search, Alexandria, browser actions, and the JSON and summary
formats are unavailable locally. Crawl and batch jobs live in memory and are
lost when the container stops.

Chromium runs as the unprivileged `node` user, with its browser sandbox enabled.
`seccomp.json` comes from Microsoft's Playwright repository at commit
`9db10d458fc69b44b6aae7d11ca5f6248befc78a`, with compatibility rules recorded
in the profile. It permits the user namespaces and sandbox chroot Chromium needs
with all container capabilities dropped. Never replace
it with `seccomp=unconfined` or disable the browser sandbox.

The local API listens only on container loopback at port 3002. Its default
network policy refuses private-network scrape targets. The HTTP MCP listener
accepts the `firecrawl-mcp` hostname and loopback hosts; access is limited to
containers on the shared gateway network. No account or credential is configured.
Temporary browser profiles and runtime files live in `/tmp`; there is no
persistent volume or host installation.

## Build and start

From this directory on a clean, committed `main`:

```sh
FIRECRAWL_REVISION="$(git rev-parse HEAD)" docker --context desktop-linux compose build
docker --context desktop-linux compose up -d --no-build
docker --context desktop-linux compose ps
```

The image records the source commit in `org.opencontainers.image.revision`.
The container starts now and uses `restart: unless-stopped`, as approved for
this installation. Stopping it explicitly also prevents automatic restart until
it is started again.

Register one Streamable HTTP server named `firecrawl` in MCPX, using the URL
above. Do not run `firecrawl-local init`; MCP clients use the existing gateway.

## Check and operate

```sh
bash -n start.sh
npm ci --ignore-scripts --no-audit --no-fund
docker --context desktop-linux compose config --quiet
docker --context desktop-linux buildx build --check .
docker --context desktop-linux compose logs --tail 50
docker --context desktop-linux compose stop
```

The health check verifies both the Local API and HTTP MCP listener. Verify actual
readiness with `firecrawl_scrape` through MCPX, and test a JavaScript page before
claiming browser rendering works. If either main process exits, the container
stops and Docker restarts it; shutdown signals are sent to both processes.

Firecrawl source is pinned to
`78054d10314547b23459cfadb30eccdb779b7ff4` and retains its AGPL-3.0 license
inside the image. The official MCP dependency and its transitive dependencies
are pinned by `package-lock.json`.
