import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { createXClient, postIdFrom, XError, type XClient } from "./x.js";

const allowedHostnames = new Set(["localhost", "127.0.0.1", "x-mcp"]);
/* MCP clients normally give up after 60 seconds. */
const CALL_TIMEOUT_MS = 55_000;
const annotations = { readOnlyHint: true, openWorldHint: true };
const cost = "Each post returned costs about $0.005 in X API credits.";

const username = z.string().regex(/^@?\w{1,15}$/).transform((value) => value.replace(/^@/, "")).describe("X handle, with or without @");
const post = z.string().min(1).max(300).describe("Post ID or x.com post link");
const nextToken = z.string().min(1).max(512).optional().describe("nextToken from the previous page of the same request");
const time = z.string().datetime().transform((value) => value.replace(/\.\d+Z$/, "Z")).optional();

const reply = async (work: () => Promise<unknown>) => {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await work()) }] };
  } catch (error) {
    const failure = error instanceof XError
      ? { code: error.code, message: error.message }
      : { code: "internal_error", message: "The X request failed." };
    return { content: [{ type: "text" as const, text: JSON.stringify(failure) }], isError: true };
  }
};

const newMcpServer = (x: XClient, disconnected: AbortSignal): McpServer => {
  const callSignal = () => AbortSignal.any([disconnected, AbortSignal.timeout(CALL_TIMEOUT_MS)]);
  const server = new McpServer({ name: "x", version: "0.1.0" });

  server.registerTool("x_search_posts", {
    title: "Search X posts",
    description: `Search public X (Twitter) posts. Supports X operators such as from:, to:, "exact phrase", OR, -is:retweet, has:links, url: and lang:. ${cost}`,
    inputSchema: {
      query: z.string().min(1).max(1024).describe("X search query. The recent scope allows 512 characters."),
      scope: z.enum(["recent", "all"]).default("recent").describe("recent: last 7 days. all: archive back to 2006, but only the last 30 days unless start_time is set."),
      sort_order: z.enum(["recency", "relevancy"]).default("relevancy"),
      max_results: z.number().int().min(10).max(100).default(10),
      start_time: time.describe("Oldest post time in UTC, for example 2026-04-01T00:00:00Z"),
      end_time: time.describe("Newest post time in UTC"),
      next_token: nextToken,
    },
    annotations,
  }, (input) => reply(() => x.search({
    query: input.query,
    scope: input.scope,
    sortOrder: input.sort_order,
    maxResults: input.max_results,
    startTime: input.start_time,
    endTime: input.end_time,
    nextToken: input.next_token,
  }, callSignal())));

  server.registerTool("x_get_posts", {
    title: "Read X posts",
    description: `Read up to 100 public X posts by ID or link, with the full text of long posts and articles. ${cost}`,
    inputSchema: { posts: z.array(post).min(1).max(100) },
    annotations,
  }, (input) => reply(async () => x.getPosts([...new Set(input.posts.map(postIdFrom))], callSignal())));

  server.registerTool("x_get_thread", {
    title: "Read an X thread",
    description: `Read the conversation around a post in time order: the first post plus a page of replies, newest page first. ${cost}`,
    inputSchema: {
      post,
      author_only: z.boolean().default(false).describe("Return only the posts by the author of the first post"),
      max_results: z.number().int().min(10).max(100).default(50),
      next_token: nextToken,
    },
    annotations,
  }, (input) => reply(async () => x.getThread({
    postId: postIdFrom(input.post),
    authorOnly: input.author_only,
    maxResults: input.max_results,
    nextToken: input.next_token,
  }, callSignal())));

  server.registerTool("x_get_user", {
    title: "Read an X profile",
    description: "Read a public X profile by handle. Costs about $0.01 in X API credits.",
    inputSchema: { username },
    annotations,
  }, (input) => reply(() => x.getUser(input.username, callSignal())));

  server.registerTool("x_get_user_posts", {
    title: "Read a user's X posts",
    description: `Read a user's latest public posts, newest first. ${cost} Each call also reads the profile.`,
    inputSchema: {
      username,
      include_replies: z.boolean().default(false),
      include_reposts: z.boolean().default(false),
      max_results: z.number().int().min(5).max(100).default(20),
      next_token: nextToken,
    },
    annotations,
  }, (input) => reply(() => x.getUserPosts({
    username: input.username,
    includeReplies: input.include_replies,
    includeReposts: input.include_reposts,
    maxResults: input.max_results,
    nextToken: input.next_token,
  }, callSignal())));

  return server;
};

const hostnameOf = (url: string): string | undefined => URL.canParse(url) ? new URL(url).hostname : undefined;

const requestIsLocal = ({ headers }: IncomingMessage): boolean =>
  allowedHostnames.has(hostnameOf(`http://${headers.host}`) ?? "") &&
  (headers.origin === undefined || allowedHostnames.has(hostnameOf(headers.origin) ?? ""));

const sendJson = (response: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void => {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  response.end(JSON.stringify(value));
};

const handleMcpPost = async (request: IncomingMessage, response: ServerResponse, x: XClient): Promise<void> => {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const disconnected = new AbortController();
  const mcp = newMcpServer(x, disconnected.signal);
  response.once("close", () => {
    disconnected.abort();
    void mcp.close().catch(() => undefined);
  });
  await mcp.connect(transport);
  await transport.handleRequest(request, response);
};

const authorized = (header: string | undefined, secret: string): boolean => {
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(header ?? "");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
};

export const createHttpServer = (x: XClient, secret: string): Server => createServer((request, response) => {
  if (!requestIsLocal(request)) return sendJson(response, 403, { error: "forbidden" });
  const path = request.url?.split("?")[0];
  if (path === "/health" && request.method === "GET") return sendJson(response, 200, { ok: true, service: "x-mcp" });
  if (path !== "/mcp") return sendJson(response, 404, { error: "not_found" });
  if (!authorized(request.headers.authorization, secret)) return sendJson(response, 401, { error: "unauthorized" });
  if (request.method !== "POST") return sendJson(response, 405, { error: "method_not_allowed" }, { allow: "POST" });
  handleMcpPost(request, response, x).catch(() => {
    if (response.headersSent) response.destroy();
    else sendJson(response, 500, { error: "internal_error" });
  });
});

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const token = process.env.X_BEARER_TOKEN?.trim();
  const secret = process.env.X_MCP_HTTP_TOKEN?.trim();
  if (!token || !secret) {
    process.stderr.write("x-mcp needs X_BEARER_TOKEN and X_MCP_HTTP_TOKEN.\n");
    process.exit(1);
  }
  const host = process.env.X_MCP_HOST ?? "127.0.0.1";
  const port = Number(process.env.X_MCP_PORT ?? 9014);
  const x = createXClient(token);
  const server = createHttpServer(x, secret);
  server.listen(port, host, () => process.stdout.write(`x-mcp listening on ${host}:${port}\n`));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      x.stop();
      server.close(() => process.exit(0));
      server.closeIdleConnections();
      setTimeout(() => process.exit(1), 5_000).unref();
    });
  }
}
