import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHttpServer } from "../src/server.js";
import { createXClient, postIdFrom, startTimeFrom, XError } from "../src/x.js";

const TOKEN = "test-token";
const SECRET = "test-secret";
const signal = new AbortController().signal;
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
  for (const value of ["hello", `https://evil.example/ada/status/${ROOT}`, `https://x.com/i/article/${ROOT}`, "1,2"]) assert.throws(() => postIdFrom(value), XError);
});

test("reads the creation time from a post ID", () => {
  assert.equal(startTimeFrom("2042292197287215230"), "2026-04-09T17:22:58Z");
  for (const sequential of ["20", "29700859247"]) assert.equal(startTimeFrom(sequential), "2006-03-21T00:00:00Z");
});

test("returns the pictures and the best MP4 of a post", async () => {
  const video = [
    { content_type: "application/x-mpegURL", url: "https://video.example/list.m3u8" },
    { content_type: "video/mp4", bit_rate: 256000, url: "https://video.example/small.mp4" },
    { content_type: "video/mp4", bit_rate: 2176000, url: "https://video.example/large.mp4" },
  ];
  const { impl, calls } = fakeFetch(() => ({
    body: {
      data: [rawPost(ROOT, { attachments: { media_keys: ["7_1", "3_2", "3_missing"] } }), rawPost(REPLY)],
      includes: { users, media: [
        { media_key: "3_2", type: "photo", url: "https://pbs.example/a.jpg", alt_text: "A cat", width: 10, height: 20 },
        { media_key: "7_1", type: "video", preview_image_url: "https://pbs.example/p.jpg", duration_ms: 9000, variants: video },
      ] },
    },
  }));
  const [post, plain] = (await createXClient(TOKEN, impl).getPosts([ROOT, REPLY], signal)).posts;
  assert.deepEqual(JSON.parse(JSON.stringify(post?.media)), [
    { type: "video", imageUrl: "https://pbs.example/p.jpg", videoUrl: "https://video.example/large.mp4", durationMs: 9000 },
    { type: "photo", imageUrl: "https://pbs.example/a.jpg", altText: "A cat", width: 10, height: 20 },
  ]);
  assert.equal(plain?.media, undefined);
  assert.match(calls[0]?.url.searchParams.get("expansions") ?? "", /attachments\.media_keys/);
});

test("returns full long posts, articles, links and unavailable posts", async () => {
  const { impl, calls } = fakeFetch(() => ({
    body: {
      data: [rawPost(ROOT, {
        note_post: { text: "the full text", entities: { urls: [{ expanded_url: "https://example.com/a" }] } },
        article: { title: "Title", plain_text: "Body", entities: { code: [{ code: "npm test" }] } },
      })],
      includes: { users },
      errors: [{ resource_id: "5", detail: "Could not find post 5." }],
    },
  }));
  const page = await createXClient(TOKEN, impl).getPosts([ROOT, "5"], signal);
  assert.equal(page.posts[0]?.text, "the full text");
  assert.equal(page.posts[0]?.url, `https://x.com/ada/status/${ROOT}`);
  assert.deepEqual(page.posts[0]?.article, { title: "Title", text: "Body", codeBlocks: ["npm test"] });
  assert.deepEqual(page.posts[0]?.links, ["https://example.com/a"]);
  assert.deepEqual(page.unavailable, [{ id: "5", reason: "Could not find post 5." }]);
  assert.equal(calls[0]?.authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0]?.url.origin, "https://api.x.com");
});

test("a thread starts at the first post and searches from its date", async () => {
  const { impl, calls } = fakeFetch((url) => url.pathname === "/2/tweets"
    ? { body: { data: [rawPost(url.searchParams.get("ids") ?? "")], includes: { users } } }
    : { body: { data: [rawPost("2039900000000000000"), rawPost(REPLY)], includes: { users }, meta: { next_token: "more" } } });
  const thread = await createXClient(TOKEN, impl, 0).getThread({ postId: REPLY, authorOnly: true, maxResults: 50 }, signal);
  assert.deepEqual(thread.posts.map(({ id }) => id), [ROOT, REPLY, "2039900000000000000"]);
  assert.equal(thread.nextToken, "more");
  const query = calls.at(-1)?.url.searchParams;
  assert.equal(query?.get("query"), `conversation_id:${ROOT} from:1`);
  assert.equal(query?.get("start_time"), startTimeFrom(ROOT));
});

test("an author-only thread leaves out other people and reports what is missing", async () => {
  const { impl } = fakeFetch((url) => {
    if (url.pathname !== "/2/tweets") return { body: { data: [], errors: [{ resource_id: "7", detail: "Search gap" }] } };
    const id = url.searchParams.get("ids") ?? "";
    return id === REPLY
      ? { body: { data: [rawPost(REPLY, { author_id: "2" })], includes: { users: [{ id: "2", name: "Bob", username: "bob" }] } } }
      : { body: { data: [rawPost(id)], includes: { users }, errors: [{ resource_id: "6", detail: "Root gap" }] } };
  });
  const thread = await createXClient(TOKEN, impl, 0).getThread({ postId: REPLY, authorOnly: true, maxResults: 50 }, signal);
  assert.deepEqual(thread.posts.map(({ id }) => id), [ROOT]);
  assert.deepEqual(thread.unavailable, [{ id: "6", reason: "Root gap" }, { id: "7", reason: "Search gap" }]);
});

test("a thread with a deleted first post still returns replies and says so", async () => {
  const { impl } = fakeFetch((url) => url.searchParams.get("ids") === ROOT
    ? { body: { errors: [{ resource_id: ROOT, detail: "Deleted" }] } }
    : { body: { data: [rawPost(REPLY)], includes: { users } } });
  const thread = await createXClient(TOKEN, impl, 0).getThread({ postId: REPLY, authorOnly: false, maxResults: 50 }, signal);
  assert.deepEqual(thread.posts.map(({ id }) => id), [REPLY]);
  assert.deepEqual(thread.unavailable, [{ id: ROOT, reason: "Deleted" }]);
});

test("an author-only thread works when X leaves out the author details", async () => {
  const { impl } = fakeFetch((url) => ({ body: { data: [rawPost(url.searchParams.get("ids") ?? REPLY)], errors: [{ resource_id: "1", detail: "No user" }] } }));
  const thread = await createXClient(TOKEN, impl, 0).getThread({ postId: ROOT, authorOnly: true, maxResults: 50 }, signal);
  assert.deepEqual(thread.posts.map(({ id }) => id), [ROOT, REPLY]);
  assert.equal(thread.unavailable?.[0]?.reason, "No user");
});

test("parallel full-archive searches are spaced, also after a failure", async () => {
  let count = 0;
  const { impl, calls } = fakeFetch(() => (++count === 1 ? { status: 503, body: { title: "Down" } } : { body: { data: [] } }));
  const client = createXClient(TOKEN, impl, 60);
  const results = await Promise.allSettled([client.search(search, signal), client.search(search, signal), client.search(search, signal)]);
  assert.deepEqual(results.map(({ status }) => status), ["rejected", "fulfilled", "fulfilled"]);
  for (const index of [1, 2]) assert.ok(calls[index]!.at - calls[index - 1]!.at >= 55);
});

test("a cancelled archive search is never sent and does not block the next one", async () => {
  const { impl, calls } = fakeFetch(() => ({ body: { data: [] } }));
  const client = createXClient(TOKEN, impl, 40);
  const cancelled = new AbortController();
  const first = client.search(search, signal);
  const second = assert.rejects(client.search(search, cancelled.signal), { code: "cancelled" });
  const third = client.search(search, signal);
  cancelled.abort();
  await Promise.all([first, second, third]);
  assert.equal(calls.length, 2);
});

test("a deadline ends the wait in the archive queue", async () => {
  const { impl, calls } = fakeFetch(() => ({ body: { data: [] } }));
  const client = createXClient(TOKEN, impl, 300);
  await client.search(search, signal);
  const startedAt = performance.now();
  await assert.rejects(client.search(search, AbortSignal.timeout(20)), { code: "cancelled" });
  assert.ok(performance.now() - startedAt < 200);
  assert.equal(calls.length, 1);
});

test("shutdown lets a sent request finish but sends nothing more", async () => {
  let answer = (): void => undefined;
  let calls = 0;
  const impl = (() => {
    calls += 1;
    return new Promise<Response>((resolve) => { answer = () => resolve(new Response(JSON.stringify({ data: [rawPost(ROOT)] }))); });
  }) as typeof fetch;
  const client = createXClient(TOKEN, impl, 20);
  const sent = client.search(search, signal);
  const queued = assert.rejects(client.search(search, signal), { code: "cancelled" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  client.stop();
  answer();
  assert.equal((await sent).posts.length, 1);
  await queued;
  await assert.rejects(client.getPosts([ROOT], signal), { code: "cancelled" });
  assert.equal(calls, 1);
});

test("a 429 pauses the archive for the retry-after time, before its body arrives", async () => {
  let calls = 0;
  const impl = (async () => {
    calls += 1;
    const body = new ReadableStream({ start: (controller) => void setTimeout(() => { controller.enqueue(new TextEncoder().encode("{}")); controller.close(); }, 60) });
    return new Response(body, { status: 429, headers: { "retry-after": "60" } });
  }) as typeof fetch;
  const client = createXClient(TOKEN, impl, 10);
  await Promise.all([1, 2].map(() => assert.rejects(client.search(search, signal), { code: "rate_limited" })));
  assert.equal(calls, 1);
});

test("archive searches stop until the 15-minute window resets", async () => {
  const reset = String(Math.ceil(Date.now() / 1000) + 60);
  const { impl, calls } = fakeFetch(() => ({ body: { data: [] }, headers: { "x-rate-limit-remaining": "0", "x-rate-limit-reset": reset } }));
  const client = createXClient(TOKEN, impl, 0);
  await client.search(search, signal);
  await assert.rejects(client.search(search, signal), { code: "rate_limited" });
  await assert.rejects(client.getThread({ postId: REPLY, authorOnly: false, maxResults: 50 }, signal), { code: "rate_limited" });
  assert.equal(calls.length, 1);
  await client.search({ ...search, scope: "recent" }, signal);
  assert.equal(calls.length, 2);
});

test("a late short retry-after does not shorten a longer archive pause", async () => {
  const answers: ((response: Response) => void)[] = [];
  const impl = (() => new Promise<Response>((resolve) => answers.push(resolve))) as typeof fetch;
  const client = createXClient(TOKEN, impl, 0);
  const calls = [1, 2].map(() => assert.rejects(client.search(search, signal), { code: "rate_limited" }));
  while (answers.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
  const limited = (seconds: string) => new Response("{}", { status: 429, headers: { "retry-after": seconds } });
  answers[0]!(limited("600"));
  await calls[0];
  answers[1]!(limited("0.001"));
  await calls[1];
  await new Promise((resolve) => setTimeout(resolve, 5));
  await assert.rejects(client.search(search, signal), { code: "rate_limited" });
  assert.equal(answers.length, 2);
});

test("rejects a recent query over 512 characters without a request", async () => {
  const { impl, calls } = fakeFetch(() => ({ body: { data: [] } }));
  await assert.rejects(createXClient(TOKEN, impl).search({ ...search, scope: "recent", query: "a".repeat(513) }, signal), { code: "invalid_query" });
  assert.equal(calls.length, 0);
});

test("explains rate limits, spent credits and rejected tokens without retries", async () => {
  for (const [status, code] of [[429, "rate_limited"], [402, "no_credits"], [401, "unauthorized"], [403, "x_http_403"]] as const) {
    const { impl, calls } = fakeFetch(() => ({ status, body: { detail: "Details" }, headers: { "x-rate-limit-reset": "1798455433" } }));
    await assert.rejects(createXClient(TOKEN, impl).getUser("ada", signal), (error: XError) =>
      error.code === code && !error.message.includes(TOKEN) && (status !== 429 || error.message.includes("2026-12-28T")));
    assert.equal(calls.length, 1);
  }
  const { impl } = fakeFetch(() => ({ status: 429, body: { type: "https://api.x.com/2/problems/usage-capped" } }));
  await assert.rejects(createXClient(TOKEN, impl).getUser("ada", signal), { code: "no_credits" });
});

const withServer = async (impl: typeof fetch, run: (baseUrl: string) => Promise<void>, archiveIntervalMs = 0): Promise<void> => {
  const server = createHttpServer(createXClient(TOKEN, impl, archiveIntervalMs), SECRET);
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
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${SECRET}` } } }));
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

test("a caller that disconnects while waiting causes no X request", async () => {
  const { impl, calls } = fakeFetch(() => ({ body: { data: [] } }));
  await withServer(impl, async (baseUrl) => {
    const call = (abort?: AbortSignal) => fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x_search_posts", arguments: { query: "llm", scope: "all" } } }),
      signal: abort,
    });
    assert.equal((await call()).status, 200);
    await assert.rejects(call(AbortSignal.timeout(60)));
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(calls.length, 1);
    assert.equal((await call()).status, 200);
    assert.equal(calls.length, 2);
  }, 250);
});

test("rejects missing secrets, other hosts, origins and methods", async () => {
  const { impl } = fakeFetch(() => ({ body: {} }));
  await withServer(impl, async (baseUrl) => {
    const status = (method: string, headers: Record<string, string>) => new Promise<number | undefined>((resolve, reject) => {
      httpRequest(`${baseUrl}/mcp`, { method, headers }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject).end();
    });
    const authorization = `Bearer ${SECRET}`;
    assert.equal(await status("POST", {}), 401);
    assert.equal(await status("POST", { authorization: "Bearer wrong-secret" }), 401);
    assert.equal(await status("POST", { authorization, host: "outside.example" }), 403);
    assert.equal(await status("POST", { authorization, origin: "https://outside.example" }), 403);
    assert.equal(await status("GET", { authorization }), 405);
    assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
  });
});
