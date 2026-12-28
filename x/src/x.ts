const API_ORIGIN = "https://api.x.com";
const ARCHIVE_PATH = "/2/tweets/search/all";
const REQUEST_TIMEOUT_MS = 30_000;
const SNOWFLAKE_EPOCH_MS = 1_288_834_974_657n;
const LAST_SEQUENTIAL_ID = 29_700_859_247n;
const ARCHIVE_START = "2006-03-21T00:00:00Z";

const POST_PARAMS = {
  "post.fields": "article,attachments,conversation_id,created_at,entities,lang,note_post,public_metrics,referenced_posts",
  expansions: "attachments.media_keys,author_id",
  "media.fields": "alt_text,duration_ms,height,preview_image_url,type,url,variants,width",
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
type RawMedia = {
  media_key: string;
  type: string;
  url?: string;
  preview_image_url?: string;
  alt_text?: string;
  duration_ms?: number;
  width?: number;
  height?: number;
  variants?: { bit_rate?: number; content_type?: string; url?: string }[];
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
  article?: { title?: string; plain_text?: string; entities?: { code?: { code?: string }[] } };
  attachments?: { media_keys?: string[] };
  public_metrics?: Record<string, number>;
  referenced_posts?: { type: string; id: string }[];
};
type RawProblem = { type?: string; title?: string; detail?: string; resource_id?: string; value?: string };
type RawResponse<T> = {
  data?: T;
  includes?: { users?: RawUser[]; media?: RawMedia[] };
  errors?: RawProblem[];
  meta?: { next_token?: string };
};

export type Media = {
  type: string;
  /** The picture, or the preview picture of a video */
  imageUrl?: string;
  /** The MP4 file with the highest bit rate */
  videoUrl?: string;
  altText?: string;
  durationMs?: number;
  width?: number;
  height?: number;
};
export type Post = {
  id: string;
  url: string;
  authorId?: string;
  author?: { username: string; name: string };
  createdAt?: string;
  lang?: string;
  text: string;
  article?: { title?: string; text?: string; codeBlocks: string[] };
  links: string[];
  media?: Media[];
  conversationId?: string;
  references: { type: string; id: string }[];
  metrics?: Record<string, number>;
};
type Unavailable = { id?: string; reason: string };
export type PostPage = { posts: Post[]; nextToken?: string; unavailable?: Unavailable[] };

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
  search: (input: SearchInput, signal: AbortSignal) => Promise<PostPage>;
  getPosts: (ids: string[], signal: AbortSignal) => Promise<PostPage>;
  getThread: (input: ThreadInput, signal: AbortSignal) => Promise<PostPage & { conversationId: string }>;
  getUser: (username: string, signal: AbortSignal) => Promise<Record<string, unknown>>;
  getUserPosts: (input: UserPostsInput, signal: AbortSignal) => Promise<PostPage>;
  /** Sends nothing more to X. Requests already sent can finish. */
  stop: () => void;
};

export const postIdFrom = (value: string): string => {
  if (/\.com\/i\/article\//.test(value)) throw new XError("invalid_post", `This link has an article ID, not a post ID. Use the link of the post that shares the article: ${value}`);
  const id = /^(?:https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/[^/]+\/(?:status|article)\/)?(\d{1,19})(?:[/?#].*)?$/.exec(value.trim())?.[1];
  if (!id) throw new XError("invalid_post", `Not a post ID or X post link: ${value}`);
  return id;
};

/*
 * Full-archive search covers only the last 30 days unless it gets a start time.
 * Post IDs carry their creation time, except the sequential IDs used before November 2010.
 */
export const startTimeFrom = (postId: string): string => {
  const id = BigInt(postId);
  if (id <= LAST_SEQUENTIAL_ID) return ARCHIVE_START;
  return new Date(Number((id >> 22n) + SNOWFLAKE_EPOCH_MS)).toISOString().replace(/\.\d{3}Z$/, "Z");
};

const toMedia = (raw: RawMedia): Media => {
  const videos = (raw.variants ?? []).filter((variant) => variant.content_type === "video/mp4" && variant.url);
  return {
    type: raw.type,
    imageUrl: raw.url ?? raw.preview_image_url,
    videoUrl: videos.sort((a, b) => (b.bit_rate ?? 0) - (a.bit_rate ?? 0))[0]?.url,
    altText: raw.alt_text,
    durationMs: raw.duration_ms,
    width: raw.width,
    height: raw.height,
  };
};

const toPost = (raw: RawPost, users: Map<string, RawUser>, media: Map<string, RawMedia>): Post => {
  const author = raw.author_id ? users.get(raw.author_id) : undefined;
  const urls = raw.note_post?.entities?.urls ?? raw.entities?.urls ?? [];
  const attached = (raw.attachments?.media_keys ?? []).flatMap((key) => media.get(key) ?? []);
  return {
    id: raw.id,
    url: `https://x.com/${author?.username ?? "i"}/status/${raw.id}`,
    authorId: raw.author_id,
    ...(author && { author: { username: author.username, name: author.name } }),
    createdAt: raw.created_at,
    lang: raw.lang,
    text: raw.note_post?.text ?? raw.text,
    /* X leaves code blocks out of plain_text, so they are returned next to it. */
    ...(raw.article && {
      article: {
        title: raw.article.title,
        text: raw.article.plain_text,
        codeBlocks: (raw.article.entities?.code ?? []).flatMap((block) => block.code ?? []),
      },
    }),
    links: [...new Set(urls.flatMap((url) => url.expanded_url ?? []))],
    ...(attached.length > 0 && { media: attached.map(toMedia) }),
    conversationId: raw.conversation_id,
    references: raw.referenced_posts ?? [],
    metrics: raw.public_metrics,
  };
};

const toPage = (response: RawResponse<RawPost[]>): PostPage => {
  const users = new Map((response.includes?.users ?? []).map((user) => [user.id, user]));
  const media = new Map((response.includes?.media ?? []).map((item) => [item.media_key, item]));
  return {
    posts: (response.data ?? []).map((raw) => toPost(raw, users, media)),
    ...(response.meta?.next_token && { nextToken: response.meta.next_token }),
    ...(response.errors?.length && {
      unavailable: response.errors.map((problem) => ({
        id: problem.resource_id ?? problem.value,
        reason: problem.detail ?? problem.title ?? "Unavailable",
      })),
    }),
  };
};

const resetFrom = (headers: Headers): number | undefined => {
  const retryAfter = Number(headers.get("retry-after"));
  if (retryAfter > 0) return Date.now() + retryAfter * 1000;
  const reset = Number(headers.get("x-rate-limit-reset"));
  return reset > 0 ? reset * 1000 : undefined;
};

const rateLimited = (resetAt: number | undefined, detail = ""): XError =>
  new XError("rate_limited", `X rate limit reached.${resetAt ? ` Try again after ${new Date(resetAt).toISOString()}.` : ""} ${detail}`.trim());

const notSent = (): XError => new XError("cancelled", "The call was cancelled or waited too long. This request was not sent to X.");

const failureFrom = ({ status, headers }: Response, body: RawProblem | undefined): XError => {
  const detail = body?.detail ?? body?.title ?? "No details from X.";
  if (status === 402 || body?.type?.endsWith("/usage-capped")) return new XError("no_credits", `X API credits or the usage cap are used up. ${detail}`);
  if (status === 429) return rateLimited(resetFrom(headers), detail);
  if (status === 401) return new XError("unauthorized", "X rejected the Bearer token.");
  return new XError(`x_http_${status}`, detail);
};

export const createXClient = (token: string, fetchImpl: typeof fetch = fetch, archiveIntervalMs = 1_100): XClient => {
  /* X allows one full-archive search per second and 300 per 15 minutes for the whole app, so parallel agents share this queue. */
  let archiveQueue: Promise<void> = Promise.resolve();
  let archivePausedUntil = 0;
  let stopped = false;
  const requireOpenArchive = (): void => {
    if (Date.now() < archivePausedUntil) throw rateLimited(archivePausedUntil);
  };

  const get = async <T>(path: string, params: Record<string, string | undefined>, signal: AbortSignal): Promise<RawResponse<T>> => {
    if (signal.aborted || stopped) throw notSent();
    const url = new URL(path, API_ORIGIN);
    for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
    let response: Response;
    let body: unknown;
    try {
      response = await fetchImpl(url, {
        headers: { authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
      if (path === ARCHIVE_PATH && (response.status === 429 || response.headers.get("x-rate-limit-remaining") === "0")) {
        archivePausedUntil = Math.max(archivePausedUntil, resetFrom(response.headers) ?? 0);
      }
      body = await response.json().catch(() => undefined);
    } catch {
      throw new XError("unreachable", "X did not answer. The request may still have used credits.");
    }
    if (!response.ok) throw failureFrom(response, body as RawProblem | undefined);
    if (typeof body !== "object" || body === null) throw new XError("invalid_response", "X returned an unreadable response.");
    return body as RawResponse<T>;
  };

  const searchArchive = async (params: Record<string, string | undefined>, signal: AbortSignal): Promise<RawResponse<RawPost[]>> => {
    if (signal.aborted) throw notSent();
    const turn = archiveQueue.then(() => {
      if (signal.aborted || stopped) throw notSent();
      requireOpenArchive();
      const response = get<RawPost[]>(ARCHIVE_PATH, params, signal);
      response.catch(() => undefined);
      /* The wrapper lets the next search start after the interval instead of after this response. */
      return { response };
    });
    archiveQueue = turn.then(() => new Promise((resolve) => setTimeout(resolve, archiveIntervalMs)), () => undefined);
    const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(notSent()), { once: true }));
    return (await Promise.race([turn, aborted])).response;
  };

  const lookupUser = async (username: string, fields: string, signal: AbortSignal): Promise<RawUser> => {
    const response = await get<RawUser>(`/2/users/by/username/${encodeURIComponent(username)}`, { "user.fields": fields }, signal);
    if (!response.data) throw new XError("user_not_found", response.errors?.[0]?.detail ?? `User not found: ${username}`);
    return response.data;
  };

  const getPosts = async (ids: string[], signal: AbortSignal): Promise<PostPage> =>
    toPage(await get<RawPost[]>("/2/tweets", { ids: ids.join(","), ...POST_PARAMS }, signal));

  return {
    getPosts,
    stop: () => { stopped = true; },

    search: async ({ query, scope, sortOrder, maxResults, startTime, endTime, nextToken }, signal) => {
      if (scope === "recent" && query.length > 512) throw new XError("invalid_query", "A recent search query can have at most 512 characters.");
      const params = {
        query,
        sort_order: sortOrder,
        max_results: String(maxResults),
        start_time: startTime,
        end_time: endTime,
        next_token: nextToken,
        ...POST_PARAMS,
      };
      return toPage(scope === "all" ? await searchArchive(params, signal) : await get<RawPost[]>("/2/tweets/search/recent", params, signal));
    },

    getThread: async ({ postId, authorOnly, maxResults, nextToken }, signal) => {
      /* A thread needs the archive, so do not pay for the first lookups while it is paused. */
      requireOpenArchive();
      const start = await getPosts([postId], signal);
      const post = start.posts[0];
      if (!post?.conversationId) throw new XError("post_unavailable", start.unavailable?.[0]?.reason ?? `Post unavailable: ${postId}`);
      const { conversationId } = post;
      const first = conversationId === post.id ? start : await getPosts([conversationId], signal);
      const root = first.posts[0];
      const authorId = root?.authorId;
      if (authorOnly && !authorId) throw new XError("post_unavailable", "The first post of this thread is unavailable, so its author is unknown.");
      const replies = toPage(await searchArchive({
        query: `conversation_id:${conversationId}${authorOnly ? ` from:${authorId}` : ""}`,
        start_time: startTimeFrom(conversationId),
        sort_order: "recency",
        max_results: String(maxResults),
        next_token: nextToken,
        ...POST_PARAMS,
      }, signal));
      const known = [root, post].filter((item) => item !== undefined && (!authorOnly || item.authorId === authorId)) as Post[];
      const posts = new Map([...known, ...replies.posts].map((item) => [item.id, item]));
      const unavailable = [...new Set([start, first, replies])].flatMap((page) => page.unavailable ?? []);
      return {
        conversationId,
        posts: [...posts.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1)),
        ...(replies.nextToken && { nextToken: replies.nextToken }),
        ...(unavailable.length > 0 && { unavailable }),
      };
    },

    getUser: async (username, signal) => {
      const user = await lookupUser(username, "created_at,description,location,name,protected,public_metrics,username,verified_type", signal);
      return { url: `https://x.com/${user.username}`, ...user };
    },

    getUserPosts: async ({ username, includeReplies, includeReposts, maxResults, nextToken }, signal) => {
      const user = await lookupUser(username, "username", signal);
      const exclude = [...(includeReplies ? [] : ["replies"]), ...(includeReposts ? [] : ["retweets"])].join(",");
      return toPage(await get<RawPost[]>(`/2/users/${user.id}/tweets`, {
        max_results: String(maxResults),
        exclude: exclude || undefined,
        pagination_token: nextToken,
        ...POST_PARAMS,
      }, signal));
    },
  };
};
