import { describe, it, expect, vi, afterEach } from "vitest";
import { NextRequest } from "next/server";

// The route captures the upstream URL at import time. Keep a legacy token set
// to prove the BFF never falls back to it.
process.env.ATLASLINK_API_URL = "http://daemon.test:9999";
process.env.ATLASLINK_API_TOKEN = "secret-token";

const { GET, POST } = await import("./route");

type Ctx = { params: Promise<{ path: string[] }> };

function request(
  url: string,
  init?: ConstructorParameters<typeof NextRequest>[1],
  authenticated = true
): NextRequest {
  const headers = new Headers(init?.headers);
  if (authenticated && !headers.has("authorization")) {
    headers.set("authorization", "Bearer user-jwt");
  }
  return new NextRequest(url, { ...init, headers });
}

function ctx(...path: string[]): Ctx {
  return { params: Promise.resolve({ path }) };
}

function stubDaemonFetch(response: () => Response): ReturnType<typeof vi.fn> {
  const fn = vi.fn(response);
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("dashboard BFF proxy", () => {
  it("forwards /api/tasks to the daemon /v1 surface, preserving the query string", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true }));

    const res = await GET(
      request("http://localhost:3000/api/tasks?status=active&limit=5"),
      ctx("tasks")
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("http://daemon.test:9999/v1/tasks?status=active&limit=5");
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });
  });

  it("forwards /api/health to the unversioned daemon root", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true }));

    await GET(request("http://localhost:3000/api/health", undefined, false), ctx("health"));

    expect(String(fetchMock.mock.calls[0][0])).toBe("http://daemon.test:9999/health");
  });

  it("forwards nested session paths under /v1", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json([]));

    await GET(
      request("http://localhost:3000/api/sessions/s-42/room/members"),
      ctx("sessions", "s-42", "room", "members")
    );

    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "http://daemon.test:9999/v1/sessions/s-42/room/members"
    );
  });

  it("requires a browser bearer and strips hop-by-hop request headers", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true }));

    const req = request("http://localhost:3000/api/tasks", {
      method: "GET",
      headers: { cookie: "session=leak", "x-client": "dash" },
    });
    await GET(req, ctx("tasks"));

    const headers: Headers = fetchMock.mock.calls[0][1].headers;
    expect(headers.get("authorization")).toBe("Bearer user-jwt");
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("x-client")).toBe("dash");
    expect(headers.get("host")).toBeNull();
  });

  it("rejects anonymous protected requests before calling the daemon", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true }));

    const res = await GET(
      request("http://localhost:3000/api/tasks", undefined, false),
      ctx("tasks")
    );

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ ok: false, error: "unauthorized" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects malformed authorization before calling the daemon", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true }));

    const res = await GET(
      request("http://localhost:3000/api/tasks", {
        headers: { authorization: "Basic dXNlcjpwYXNz" },
      }),
      ctx("tasks")
    );

    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a stream ticket on a non-stream protected route", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true }));

    const res = await GET(
      request("http://localhost:3000/api/tasks?ticket=stream-ticket", undefined, false),
      ctx("tasks")
    );

    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards a stream ticket only on SSE routes", async () => {
    const fetchMock = stubDaemonFetch(
      () => new Response(": keep-alive\n\n", { headers: { "content-type": "text/event-stream" } })
    );

    const res = await GET(
      request("http://localhost:3000/api/events?ticket=stream-ticket&lastEventId=42", undefined, false),
      ctx("events")
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("http://daemon.test:9999/v1/events?ticket=stream-ticket&lastEventId=42");
    expect(init.headers.get("authorization")).toBeNull();
  });

  it("forwards notification stream tickets through the BFF", async () => {
    const fetchMock = stubDaemonFetch(
      () => new Response(": keep-alive\n\n", { headers: { "content-type": "text/event-stream" } })
    );

    const res = await GET(
      request("http://localhost:3000/api/notifications/stream?ticket=stream-ticket", undefined, false),
      ctx("notifications", "stream")
    );

    expect(res.status).toBe(200);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "http://daemon.test:9999/v1/notifications/stream?ticket=stream-ticket"
    );
  });

  it.each(["login", "register"])("allows public auth %s without browser credentials", async (route) => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true }));

    const res = await POST(
      request(`http://localhost:3000/api/auth/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "user@example.com", password: "password123" }),
      }, false),
      ctx("auth", route)
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].headers.get("authorization")).toBeNull();
  });

  it("rejects stream tickets on non-GET requests", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true }));

    const res = await POST(
      request("http://localhost:3000/api/events?ticket=stream-ticket", { method: "POST" }, false),
      ctx("events")
    );

    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards a bodyless POST without inventing an empty JSON body", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true, ticket: "t" }));

    const res = await POST(request("http://localhost:3000/api/auth/stream-ticket", { method: "POST" }), ctx("auth", "stream-ticket"));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("http://daemon.test:9999/v1/auth/stream-ticket");
    // an empty string + application/json is what the daemon rejects as malformed
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).get("content-type")).toBeNull();
    expect(res.status).toBe(200);
  });

  it("drops a copied JSON content type when a bodyless POST declares one", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true, ticket: "t" }));

    const res = await POST(
      request("http://localhost:3000/api/auth/stream-ticket", { method: "POST", headers: { "content-type": "application/json" } }),
      ctx("auth", "stream-ticket"),
    );

    const [, init] = fetchMock.mock.calls[0];
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).get("content-type")).toBeNull();
    expect(res.status).toBe(200);
  });

  it("still forwards a JSON body when the browser sent one", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true }));

    await POST(
      request("http://localhost:3000/api/tasks/ses-1/reply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reply: "go" }),
      }),
      ctx("tasks", "ses-1", "reply")
    );

    const [, init] = fetchMock.mock.calls[0];
    expect(init.body).toBe('{"reply":"go"}');
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
  });

  it("keeps stream-ticket issuance protected", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true, ticket: "ticket" }));

    const res = await POST(
      request("http://localhost:3000/api/auth/stream-ticket", { method: "POST" }, false),
      ctx("auth", "stream-ticket")
    );

    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects encoded path separators before classifying a stream route", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true }));

    const res = await GET(
      request("http://localhost:3000/api/events/..%5Cauth%5Ckeys?ticket=stream-ticket", undefined, false),
      ctx("events", "..\\auth\\keys")
    );

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes through the daemon rejection for an expired bearer", async () => {
    stubDaemonFetch(() => Response.json({ ok: false, error: "unauthorized" }, { status: 401 }));

    const res = await GET(
      request("http://localhost:3000/api/tasks", {
        headers: { authorization: "Bearer expired-jwt" },
      }),
      ctx("tasks")
    );

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ ok: false, error: "unauthorized" });
  });

  it("forwards a browser-supplied bearer unchanged", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true }));

    const req = request("http://localhost:3000/api/tasks", {
      method: "GET",
      headers: { authorization: "Bearer user-jwt" },
    });
    await GET(req, ctx("tasks"));

    const headers: Headers = fetchMock.mock.calls[0][1].headers;
    expect(headers.get("authorization")).toBe("Bearer user-jwt");
  });

  it("forwards POST bodies with their content type", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true }, { status: 201 }));

    const req = request("http://localhost:3000/api/tasks/s-1/reply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });
    await POST(req, ctx("tasks", "s-1", "reply"));

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("http://daemon.test:9999/v1/tasks/s-1/reply");
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"text":"hi"}');
    expect(init.headers.get("content-type")).toBe("application/json");
  });

  it("passes upstream status and headers through without leaking set-cookie", async () => {
    stubDaemonFetch(() =>
      new Response(JSON.stringify({ error: "not found" }), {
        status: 404,
        headers: {
          "content-type": "application/json",
          "x-daemon": "yes",
          "set-cookie": "daemon=secret; Path=/",
        },
      })
    );

    const res = await GET(request("http://localhost:3000/api/tasks/s-1"), ctx("tasks", "s-1"));

    expect(res.status).toBe(404);
    expect(res.headers.get("x-daemon")).toBe("yes");
    expect(res.headers.get("set-cookie")).toBeNull();
    await expect(res.json()).resolves.toEqual({ error: "not found" });
  });

  it("returns 504 when the daemon is unreachable within the timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new DOMException("The operation timed out", "TimeoutError");
      })
    );

    const res = await GET(request("http://localhost:3000/api/tasks"), ctx("tasks"));

    expect(res.status).toBe(504);
    await expect(res.json()).resolves.toMatchObject({ ok: false });
  });

  it("rejects non-forwardable methods with 405", async () => {
    const fetchMock = stubDaemonFetch(() => Response.json({ ok: true }));

    const res = await GET(
      request("http://localhost:3000/api/tasks", { method: "HEAD" }),
      ctx("tasks")
    );

    expect(res.status).toBe(405);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("omits the timeout signal for event streams so SSE stays open", async () => {
    const fetchMock = stubDaemonFetch(
      () => new Response(": keep-alive\n\n", { headers: { "content-type": "text/event-stream" } })
    );

    await GET(request("http://localhost:3000/api/events?lastEventId=42"), ctx("events"));

    const [, init] = fetchMock.mock.calls[0];
    expect(String(fetchMock.mock.calls[0][0])).toContain("/v1/events?lastEventId=42");
    expect(init.signal).toBeUndefined();
  });
});
