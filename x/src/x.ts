const API_ORIGIN = "https://api.x.com";
const REQUEST_TIMEOUT_MS = 30_000;
const SNOWFLAKE_EPOCH_MS = 1_288_834_974_657n;

const POST_PARAMS = {
  "post.fields": "article,conversation_id,created_at,entities,lang,note_post,public_metrics,referenced_posts",
  expansions: "author_id",
  "user.fields": "name,username",
};

export class XError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

type RawUrl = { expanded_url?: string };
type RawUser = {
  id: string;
  name: string;
  username: string;
  created_at?: string;
  description?: string;
  location?: string;
  protected?: boolean;
  verified_type?: string;
  public_metrics?: Record<string, number>;
};
type RawPost = {
  id: string;
  text: string;
  author_id?: string;
  conversation_id?: string;
  created_at?: string;
  lang?: string;
  entities?: { urls?: RawUrl[] };
  note_post?: { text?: string; entities?: { urls?: RawUrl[] } };
  article?: { title?: string; plain_text?: string };
  public_metrics?: Record<string, number>;
  referenced_posts?: { type: string; id: string }[];
};
type RawProblem = { title?: string; detail?: string; resource_id?: string; value?: string };
type RawResponse<T> = {
  data?: T;
  includes?: { users?: RawUser[] };
  errors?: RawProblem[];
  meta?: { next_token?: string };
};

export type Post = {
  id: string;
  url: string;
  author?: { username: string; name: string };
  createdAt?: string;
  lang?: string;
  text: string;
  article?: { title?: string; text?: string };
  links: string[];
  conversationId?: string;
  references: { type: string; id: string }[];
  metrics?: Record<string, number>;
};
export type PostPage = { posts: Post[]; nextToken?: string; unavailable?: { id?: string; reason: string }[] };

export type SearchInput = {
  query: string;
  scope: "recent" | "all";
  sortOrder: "recency" | "relevancy";
  maxResults: number;
  startTime?: string;
  endTime?: string;
  nextToken?: string;
};
export type UserPostsInput = {
  username: string;
  includeReplies: boolean;
  includeReposts: boolean;
  maxResults: number;
  nextToken?: string;
};
export type ThreadInput = { postId: string; authorOnly: boolean; maxResults: number; nextToken?: string };

export type XClient = {
  search: (input: SearchInput) => Promise<PostPage>;
  getPosts: (ids: string[]) => Promise<PostPage>;
  getThread: (input: ThreadInput) => Promise<PostPage & { conversationId: string }>;
  getUser: (username: string) => Promise<Record<string, unknown>>;
  getUserPosts: (input: UserPostsInput) => Promise<PostPage>;
};

export const postIdFrom = (value: string): string => {
  const id = /^(?:https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/[^/]+\/(?:status|article)\/)?(\d{1,19})(?:[/?#].*)?$/.exec(value.trim())?.[1];
  if (!id) throw new XError("invalid_post", `Not a post ID or X post link: ${value}`);
  return id;
};

/* Post IDs carry their creation time. Full-archive search covers only the last 30 days unless it gets a start time. */
export const startTimeFrom = (postId: string): string =>
  new Date(Number((BigInt(postId) >> 22n) + SNOWFLAKE_EPOCH_MS)).toISOString().replace(/\.\d{3}Z$/, "Z");

const toPost = (raw: RawPost, users: Map<string, RawUser>): Post => {
  const author = raw.author_id ? users.get(raw.author_id) : undefined;
  const urls = raw.note_post?.entities?.urls ?? raw.entities?.urls ?? [];
  return {
    id: raw.id,
    url: `https://x.com/${author?.username ?? "i"}/status/${raw.id}`,
    ...(author && { author: { username: author.username, name: author.name } }),
    createdAt: raw.created_at,
    lang: raw.lang,
    text: raw.note_post?.text ?? raw.text,
    ...(raw.article && { article: { title: raw.article.title, text: raw.article.plain_text } }),
    links: [...new Set(urls.flatMap((url) => url.expanded_url ?? []))],
    conversationId: raw.conversation_id,
    references: raw.referenced_posts ?? [],
    metrics: raw.public_metrics,
  };
};

const toPage = (response: RawResponse<RawPost[]>): PostPage => {
  const users = new Map((response.includes?.users ?? []).map((user) => [user.id, user]));
  return {
    posts: (response.data ?? []).map((raw) => toPost(raw, users)),
    ...(response.meta?.next_token && { nextToken: response.meta.next_token }),
    ...(response.errors?.length && {
      unavailable: response.errors.map((problem) => ({
        id: problem.resource_id ?? problem.value,
        reason: problem.detail ?? problem.title ?? "Unavailable",
      })),
    }),
  };
};

const failureFrom = (status: number, body: RawProblem | undefined, resetSeconds: string | null): XError => {
  const detail = body?.detail ?? body?.title ?? "No details from X.";
  if (status === 429) {
    const reset = resetSeconds ? ` Try again after ${new Date(Number(resetSeconds) * 1000).toISOString()}.` : "";
    return new XError("rate_limited", `X rate limit reached.${reset} ${detail}`);
  }
  if (status === 401) return new XError("unauthorized", "X rejected the Bearer token.");
  if (status === 402) return new XError("no_credits", `X API credits or the spending limit are used up. ${detail}`);
  return new XError(`x_http_${status}`, detail);
};

export const createXClient = (token: string, fetchImpl: typeof fetch = fetch, archiveIntervalMs = 1_100): XClient => {
  const get = async <T>(path: string, params: Record<string, string | undefined>): Promise<RawResponse<T>> => {
    const url = new URL(path, API_ORIGIN);
    for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
    let response: Response;
    let body: unknown;
    try {
      response = await fetchImpl(url, {
        headers: { authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      body = await response.json().catch(() => undefined);
    } catch {
      throw new XError("unreachable", "X did not answer. The request may still have used credits.");
    }
    if (!response.ok) throw failureFrom(response.status, body as RawProblem | undefined, response.headers.get("x-rate-limit-reset"));
    if (typeof body !== "object" || body === null) throw new XError("invalid_response", "X returned an unreadable response.");
    return body as RawResponse<T>;
  };

  /* X allows one full-archive search per second for the whole app, so parallel agents share this queue. */
  let archiveQueue: Promise<unknown> = Promise.resolve();
  const searchArchive = (params: Record<string, string | undefined>): Promise<RawResponse<RawPost[]>> => {
    const result = archiveQueue.then(() => get<RawPost[]>("/2/tweets/search/all", params));
    archiveQueue = result.catch(() => undefined).then(() => new Promise((resolve) => setTimeout(resolve, archiveIntervalMs)));
    return result;
  };

  const lookupUser = async (username: string, fields: string): Promise<RawUser> => {
    const response = await get<RawUser>(`/2/users/by/username/${encodeURIComponent(username)}`, { "user.fields": fields });
    if (!response.data) throw new XError("user_not_found", response.errors?.[0]?.detail ?? `User not found: ${username}`);
    return response.data;
  };

  const getPosts = async (ids: string[]): Promise<PostPage> =>
    toPage(await get<RawPost[]>("/2/tweets", { ids: ids.join(","), ...POST_PARAMS }));

  return {
    getPosts,

    search: async ({ query, scope, sortOrder, maxResults, startTime, endTime, nextToken }) => {
      const params = {
        query,
        sort_order: sortOrder,
        max_results: String(maxResults),
        start_time: startTime,
        end_time: endTime,
        next_token: nextToken,
        ...POST_PARAMS,
      };
      return toPage(scope === "all" ? await searchArchive(params) : await get<RawPost[]>("/2/tweets/search/recent", params));
    },

    getThread: async ({ postId, authorOnly, maxResults, nextToken }) => {
      const start = await getPosts([postId]);
      const post = start.posts[0];
      if (!post?.conversationId) throw new XError("post_unavailable", start.unavailable?.[0]?.reason ?? `Post unavailable: ${postId}`);
      const { conversationId } = post;
      const root = conversationId === post.id ? post : (await getPosts([conversationId])).posts[0];
      if (authorOnly && !root?.author) throw new XError("post_unavailable", "The first post of this thread is unavailable, so its author is unknown.");
      const replies = toPage(await searchArchive({
        query: `conversation_id:${conversationId}${authorOnly ? ` from:${root?.author?.username}` : ""}`,
        start_time: startTimeFrom(conversationId),
        sort_order: "recency",
        max_results: String(maxResults),
        next_token: nextToken,
        ...POST_PARAMS,
      }));
      const known = [root, post].filter((item) => item !== undefined);
      const posts = new Map([...known, ...replies.posts].map((item) => [item.id, item]));
      return {
        conversationId,
        posts: [...posts.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1)),
        ...(replies.nextToken && { nextToken: replies.nextToken }),
      };
    },

    getUser: async (username) => {
      const user = await lookupUser(username, "created_at,description,location,name,protected,public_metrics,username,verified_type");
      return { url: `https://x.com/${user.username}`, ...user };
    },

    getUserPosts: async ({ username, includeReplies, includeReposts, maxResults, nextToken }) => {
      const user = await lookupUser(username, "username");
      const exclude = [...(includeReplies ? [] : ["replies"]), ...(includeReposts ? [] : ["retweets"])].join(",");
      return toPage(await get<RawPost[]>(`/2/users/${user.id}/tweets`, {
        max_results: String(maxResults),
        exclude: exclude || undefined,
        pagination_token: nextToken,
        ...POST_PARAMS,
      }));
    },
  };
};
