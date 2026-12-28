# X MCP

A small read-only MCP server for public X (Twitter) posts and profiles, using the
official X API v2. It cannot post, like, follow, or read private data.

## Tools

| Tool | Reads |
| --- | --- |
| `x_search_posts` | Posts from the last 7 days, or the full archive with `scope: "all"` |
| `x_get_posts` | Up to 100 posts by ID or link, with full long posts and articles |
| `x_get_thread` | The first post of a conversation and a page of its replies |
| `x_get_user` | A public profile |
| `x_get_user_posts` | A user's latest posts |

Posts carry links to their pictures and to the MP4 file of a video. The server does not download
them.

Full-archive search covers only the last 30 days unless `start_time` is set.
X allows one full-archive search per second and 300 per 15 minutes, so all callers
share one queue. When the 15-minute limit is used up, archive searches fail until it
resets. A call that is cancelled or waits over 55 seconds sends no further requests.
The server does not retry failed requests.

The server is stateless, so it stops a call when its connection closes, but it cannot
act on an MCP `notifications/cancelled` message. MCPX does not forward the
cancellations of its clients.

## Cost

X bills each resource returned: $0.005 per post and $0.010 per profile when this
was written. X normally charges once per resource per UTC day. The author details
returned with posts may also be billed as profiles; check the Developer Console.
Set the spending limit there, because this server does not enforce a budget.
See [X API pricing](https://docs.x.com/x-api/getting-started/pricing).

## Credentials

Create an app in the [X Developer Console](https://console.x.com). Put its App-only
Bearer token and a random gateway secret (`openssl rand -hex 32`) in
`~/.config/x-mcp/service.env`, with mode `0600`:

```sh
X_BEARER_TOKEN=...
X_MCP_HTTP_TOKEN=...
```

`X_MCP_ENV_FILE` selects another file. The X token goes only to `api.x.com`. MCPX
sends the gateway secret in its `Authorization: Bearer` header, so other containers
on the shared network cannot spend X credits. Docker keeps environment values in
container metadata, so anyone with access to the Docker engine can read them.
Recreate the container after a change, and update MCPX if the secret changed.

## Build and start

From this directory on a clean, committed `main`:

```sh
X_MCP_REVISION="$(git rev-parse HEAD)" docker --context desktop-linux compose build
docker --context desktop-linux compose up -d --no-build
docker --context desktop-linux compose ps
```

The container uses `restart: unless-stopped`, as approved for this installation.
It has no host ports or mounts. Register one Streamable HTTP server named `x` in
MCPX with the URL `http://x-mcp:9014/mcp` and the `Authorization` header above.

## Checks

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run lint
npm run typecheck
npm test
docker --context desktop-linux buildx build --check .
```

The tests use fake responses and spend no credits. The health check covers only
the local server, so verify X access with one small read through MCPX.
