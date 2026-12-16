import { NextRequest, NextResponse } from "next/server";

// Daemon origin, read at runtime (server-side). Dev defaults to the loopback
// daemon; production sets it to the EC2 backend URL.
const API_URL = process.env.ATLASLINK_API_URL ?? "http://127.0.0.1:3000";
const PUBLIC_PATHS = new Set(["health", "auth/login", "auth/register"]);

function isPublicPath(path: string[]): boolean {
  return PUBLIC_PATHS.has(path.join("/"));
}

function isBearer(value: string | null): value is string {
  return value !== null && /^Bearer \S+$/.test(value);
}

function isSafePath(path: string[]): boolean {
  return path.every((segment) =>
    segment.length > 0
    && segment !== "."
    && segment !== ".."
    && !/[\\/?#\u0000-\u001f]/.test(segment)
    && !/%(?:2f|5c|3f|23|00)/i.test(segment)
  );
}

function isStreamPath(path: string[]): boolean {
  const joined = path.join("/");
  return joined === "events"
    || /^events\/[^/]+$/.test(joined)
    || /^projects\/[^/]+\/events$/.test(joined)
    || joined === "notifications/stream";
}

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const FORWARDABLE = ["get", "post", "put", "patch", "delete"] as const;

// hop-by-hop headers that must not be handed back to the browser (the stream
// recomputes length; Connection/Upgrade belong to the transport, not the body;
// Content-Encoding is dropped because undici already decompressed the upstream
// body — forwarding `br` would make the browser gunzip a plain JSON payload;
// set-cookie is stripped so daemon cookies do not leak to the browser)
const STRIP_RESPONSE_HEADERS = ["connection", "keep-alive", "transfer-encoding", "upgrade", "content-length", "content-encoding", "set-cookie"];

async function proxy(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }): Promise<NextResponse> {
  const method = req.method.toLowerCase();
  if (!(FORWARDABLE as readonly string[]).includes(method)) {
    return NextResponse.json({ ok: false, error: "method not supported" }, { status: 405 });
  }

  const { path } = await ctx.params;
  if (!isSafePath(path)) {
    return NextResponse.json({ ok: false, error: "invalid path" }, { status: 400 });
  }
  // path may be an empty array for a bare /api request
  // daemon API routes are versioned under /v1; /health stays on the root app
  const daemonPath = path.join("/");
  const target = `${API_URL}/${daemonPath === "health" ? daemonPath : `v1/${daemonPath}`}${req.nextUrl.search}`;

  const headers = new Headers();
  for (const [key, value] of req.headers) {
    const lower = key.toLowerCase();
    if (["host", "connection", "content-length", "cookie", "x-forwarded-for", "x-real-ip"].includes(lower)) continue;
    headers.set(key, value);
  }
  // The daemon is the credential verifier. The BFF only requires a browser
  // bearer on protected routes; it must never upgrade anonymous visitors to
  // the shared system token.
  const browserAuth = req.headers.get("authorization");
  const streamTicket = req.nextUrl.searchParams.get("ticket");
  const authorized = isBearer(browserAuth) || (req.method === "GET" && isStreamPath(path) && Boolean(streamTicket));
  if (!isPublicPath(path) && !authorized) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  if (browserAuth) headers.set("authorization", browserAuth);

  // A bodyless POST is legitimate (stream-ticket, interrupt): forwarding an
  // empty string with a JSON content-type makes the daemon reject the request
  // as malformed JSON, so only declare a body when the browser sent one.
  const rawBody = method === "get" ? "" : await req.text();
  const body = rawBody.length > 0 ? rawBody : undefined;
  if (body !== undefined) headers.set("content-type", req.headers.get("content-type") ?? "application/json");
  else headers.delete("content-type");

  // SSE streams are long-lived by design — the 30s timeout is for REST only.
  // An aborted stream would force EventSource into a reconnect loop that
  // fights Last-Event-ID resume. Direct browser streams (A3 ticket) bypass
  // the BFF entirely; this fallback path must not cut them either. Match
  // exact trailing segments so a future `streaming-*` REST route keeps its
  // timeout.
  const tail = path.slice(-2).join("/");
  const isEventStream = path.at(-1) === "events" || tail === "notifications/stream";
  const signal = isEventStream ? undefined : AbortSignal.timeout(30000);

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body,
      // route handlers must not let the data cache treat daemon responses as static
      cache: "no-store",
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError")) {
      return NextResponse.json({ ok: false, error: "daemon request timed out" }, { status: 504 });
    }
    throw err;
  }

  const responseHeaders = new Headers();
  for (const [key, value] of upstream.headers) {
    if (STRIP_RESPONSE_HEADERS.includes(key.toLowerCase())) continue;
    responseHeaders.set(key, value);
  }
  // Observability for opaque browser errors (e.g. room chat "not found"):
  // log which upstream route answered with a failure status. The query
  // string is stripped — ids stay out of the server logs.
  if (!upstream.ok) {
    console.warn(`[bff] ${req.method} /${path.join("/")} -> ${upstream.status}`);
    // The daemon answers every failure with JSON. A non-JSON failure body can
    // only come from the hosting edge (gateway 404 or 502 pages) — normalize
    // those into a 504 so the client keeps retrying instead of rendering a
    // dead 404.
    const contentType = upstream.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) {
      return NextResponse.json({ ok: false, error: "daemon request timed out" }, { status: 504 });
    }
  }
  // upstream.body streams — SSE frames pass through verbatim instead of buffering
  return new NextResponse(upstream.body, { status: upstream.status, headers: responseHeaders });
}

export const GET = proxy;
export const POST = proxy;
export const PUT = proxy;
export const PATCH = proxy;
export const DELETE = proxy;