import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHttpServer } from "../src/server.js";
import { createXClient, postIdFrom, startTimeFrom, XError } from "../src/x.js";

const TOKEN = "test-token";
const ROOT = "2039805659525644595";
const REPLY = "2039814446479192187";
const users = [{ id: "1", name: "Ada", username: "ada" }];
const rawPost = (id: string, extra: object = {}) => ({ id, text: `short ${id}`, author_id: "1", conversation_id: ROOT, ...extra });

const fakeFetch = (respond: (url: URL) => { status?: number; body: unknown; headers?: Record<string, string> }) => {
  const calls: { url: URL; authorization: string | null; at: number }[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, authorization: new Headers(init?.headers).get("authorization"), at: performance.now() });
    const { status = 200, body, headers } = respond(url);
    return new Response(JSON.stringify(body), { status, headers });
  }) as typeof fetch;
  return { impl, calls };
};

const search = { query: "llm", scope: "all", sortOrder: "recency", maxResults: 10 } as const;

test("accepts post IDs and X links only", () => {
  for (const value of [ROOT, `https://x.com/ada/status/${ROOT}?s=20`, `https://twitter.com/ada/status/${ROOT}/photo/1`, `https://x.com/ada/article/${ROOT}`]) {
    assert.equal(postIdFrom(value), ROOT);
  }
  for (const value of ["hello", `https://evil.example/ada/status/${ROOT}`, "1,2"]) assert.throws(() => postIdFrom(value), XError);
});

test("reads the creation time from a post ID", () => {
  assert.equal(startTimeFrom("2042292197287215230"), "2026-04-09T17:22:58Z");
});

test("returns full long posts, articles, links and unavailable posts", async () => {
  const { impl, calls } = fakeFetch(() => ({
    body: {
      data: [rawPost(ROOT, {
        note_post: { text: "the full text", entities: { urls: [{ expanded_url: "https://example.com/a" }] } },
        article: { title: "Title", plain_text: "Body" },
      })],
      includes: { users },
      errors: [{ resource_id: "5", detail: "Could not find post 5." }],
    },
  }));
  const page = await createXClient(TOKEN, impl).getPosts([ROOT, "5"]);
  assert.equal(page.posts[0]?.text, "the full text");
  assert.equal(page.posts[0]?.url, `https://x.com/ada/status/${ROOT}`);
  assert.deepEqual(page.posts[0]?.article, { title: "Title", text: "Body" });
  assert.deepEqual(page.posts[0]?.links, ["https://example.com/a"]);
  assert.deepEqual(page.unavailable, [{ id: "5", reason: "Could not find post 5." }]);
  assert.equal(calls[0]?.authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0]?.url.origin, "https://api.x.com");
});

test("a thread starts at the first post and searches from its date", async () => {
  const { impl, calls } = fakeFetch((url) => url.pathname === "/2/tweets"
    ? { body: { data: [rawPost(url.searchParams.get("ids") ?? "")], includes: { users } } }
    : { body: { data: [rawPost("2039900000000000000"), rawPost(REPLY)], includes: { users }, meta: { next_token: "more" } } });
  const thread = await createXClient(TOKEN, impl, 0).getThread({ postId: REPLY, authorOnly: true, maxResults: 50 });
  assert.deepEqual(thread.posts.map(({ id }) => id), [ROOT, REPLY, "2039900000000000000"]);
  assert.equal(thread.nextToken, "more");
  const query = calls.at(-1)?.url.searchParams;
  assert.equal(query?.get("query"), `conversation_id:${ROOT} from:ada`);
  assert.equal(query?.get("start_time"), startTimeFrom(ROOT));
});

test("parallel full-archive searches are spaced, also after a failure", async () => {
  let count = 0;
  const { impl, calls } = fakeFetch(() => (++count === 1 ? { status: 503, body: { title: "Down" } } : { body: { data: [] } }));
  const client = createXClient(TOKEN, impl, 60);
  const results = await Promise.allSettled([client.search(search), client.search(search), client.search(search)]);
  assert.deepEqual(results.map(({ status }) => status), ["rejected", "fulfilled", "fulfilled"]);
  for (const index of [1, 2]) assert.ok(calls[index]!.at - calls[index - 1]!.at >= 55);
});

test("explains rate limits, spent credits and rejected tokens without retries", async () => {
  for (const [status, code] of [[429, "rate_limited"], [402, "no_credits"], [401, "unauthorized"], [403, "x_http_403"]] as const) {
    const { impl, calls } = fakeFetch(() => ({ status, body: { detail: "Details" }, headers: { "x-rate-limit-reset": "1798455433" } }));
    await assert.rejects(createXClient(TOKEN, impl).getUser("ada"), (error: XError) =>
      error.code === code && !error.message.includes(TOKEN) && (status !== 429 || error.message.includes("2026-12-28T")));
    assert.equal(calls.length, 1);
  }
});

const withServer = async (impl: typeof fetch, run: (baseUrl: string) => Promise<void>): Promise<void> => {
  const server = createHttpServer(createXClient(TOKEN, impl, 0));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

test("serves read-only tools over MCP and reports failures as tool errors", async () => {
  const { impl, calls } = fakeFetch((url) => url.pathname.endsWith("/tweets")
    ? { body: { data: [rawPost(ROOT)], includes: { users } } }
    : { body: { data: users[0] } });
  await withServer(impl, async (baseUrl) => {
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(({ name }) => name).sort(), ["x_get_posts", "x_get_thread", "x_get_user", "x_get_user_posts", "x_search_posts"]);
    assert.ok(tools.every(({ annotations }) => annotations?.readOnlyHint));

    const result = await client.callTool({ name: "x_get_user_posts", arguments: { username: "@ada" } });
    assert.ok(!result.isError);
    assert.equal(calls[0]?.url.pathname, "/2/users/by/username/ada");
    assert.equal(calls[1]?.url.searchParams.get("exclude"), "replies,retweets");

    const invalid = await client.callTool({ name: "x_get_posts", arguments: { posts: ["nope"] } });
    assert.equal(invalid.isError, true);
    assert.equal(calls.length, 2);
    await client.close();
  });
});

test("rejects other hosts, origins and methods", async () => {
  const { impl } = fakeFetch(() => ({ body: {} }));
  await withServer(impl, async (baseUrl) => {
    const status = (method: string, headers: Record<string, string>) => new Promise<number | undefined>((resolve, reject) => {
      httpRequest(`${baseUrl}/mcp`, { method, headers }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject).end();
    });
    assert.equal(await status("POST", { host: "outside.example" }), 403);
    assert.equal(await status("POST", { origin: "https://outside.example" }), 403);
    assert.equal(await status("GET", {}), 405);
    assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
  });
});
