import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useNotifications } from "./useNotifications";

const NOTIFS = [
  { id: "n-1", userId: "u-1", sessionId: "ses-a", kind: "mention", excerpt: "hey", readAt: null, createdAt: "2026-11-14T10:00:00Z" },
];

// tenant B reuses the same bell id — a leaked receipt or snapshot from tenant
// A must never touch it, so the id alone cannot prove which tenant data won
const U2_NOTIFS = [
  { id: "n-1", userId: "u-2", sessionId: "ses-z", kind: "mention", excerpt: "bell", readAt: null, createdAt: "2026-11-14T10:00:00Z" },
];

const apiMock = vi.hoisted(() => ({
  getNotifications: vi.fn(),
  markNotificationRead: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  getNotifications: apiMock.getNotifications,
  markNotificationRead: apiMock.markNotificationRead,
  // same contract as the real helper: ticket from the stubbed global fetch
  fetchStreamTicket: async () => {
    const res = await fetch("/api/auth/stream-ticket", { method: "POST" });
    if (!res.ok) throw new Error(`ticket ${res.status}`);
    const body = (await res.json()) as { ticket?: unknown };
    if (typeof body.ticket !== "string" || body.ticket.length === 0) throw new Error("no ticket");
    return body.ticket;
  },
}));

const authMock = vi.hoisted(() => ({
  session: null as null | { jwt: string; email: string; userId: string },
  listeners: new Set<() => void>(),
}));

vi.mock("@/lib/auth", () => ({
  loadAuth: () => authMock.session,
  subscribeAuth: (fn: () => void) => {
    authMock.listeners.add(fn);
    return () => {
      authMock.listeners.delete(fn);
    };
  },
}));

// the hook learns about sign-in changes through subscribeAuth, so tests that
// swap the session must deliver the event like the real auth store does
function notifyAuth(): void {
  for (const fn of authMock.listeners) fn();
}

type Listener = (msg: { data: string }) => void;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  closed = false;
  listeners = new Map<string, Listener[]>();
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  emit(type: string, data: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn({ data: JSON.stringify(data) });
  }
  close(): void {
    this.closed = true;
  }
}

describe("useNotifications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.listeners.clear();
    authMock.session = { jwt: "test-jwt", email: "t@e.com", userId: "u-1" };
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: true, ticket: "tkt.jwt.sig", expiresAt: new Date().toISOString() })));
    apiMock.getNotifications.mockResolvedValue({
      ok: true,
      notifications: NOTIFS,
      total: 1,
      unreadCount: 1,
      unreadBySession: { "ses-a": 1 },
      limit: 50,
      offset: 0,
    });
    apiMock.markNotificationRead.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("loads the snapshot and exposes counts", async () => {
    const { result } = renderHook(() => useNotifications());
    await waitFor(() => expect(result.current.unreadCount).toBe(1));
    expect(result.current.notifications).toHaveLength(1);
    expect(result.current.unreadBySession).toEqual({ "ses-a": 1 });
    // no API host configured → BFF stream with a short-lived ticket
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    expect(FakeEventSource.instances[0].url).toBe("/api/notifications/stream?ticket=tkt.jwt.sig");
  });

  it("prepends live bells and marks them read", async () => {
    const { result } = renderHook(() => useNotifications());
    await waitFor(() => expect(result.current.unreadCount).toBe(1));
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    const es = FakeEventSource.instances[0];
    act(() => {
      es.emit("notification.created", {
        notification: { id: "n-2", userId: "u-1", sessionId: "ses-b", kind: "reply", excerpt: "ack", readAt: null, createdAt: "2026-11-14T10:01:00Z" },
      });
    });
    expect(result.current.unreadCount).toBe(2);
    expect(result.current.unreadBySession).toEqual({ "ses-a": 1, "ses-b": 1 });

    await act(async () => {
      await result.current.markRead("n-2");
    });
    expect(apiMock.markNotificationRead).toHaveBeenCalledWith("n-2");
    expect(result.current.unreadCount).toBe(1);
    expect(result.current.unreadBySession).toEqual({ "ses-a": 1 });
  });
});

describe("useNotifications stream robustness", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.listeners.clear();
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: true, ticket: "tkt.jwt.sig", expiresAt: new Date().toISOString() })));
    authMock.session = { jwt: "test-jwt", email: "t@e.com", userId: "u-1" };
    // identity-sensitive snapshot: tenant B's fetch resolves to B's own
    // (same-id) bells, so a leaked snapshot or receipt from tenant A is
    // visible instead of hiding behind an empty list
    apiMock.getNotifications.mockImplementation(async () => {
      if (authMock.session?.userId === "u-2") {
        return {
          ok: true,
          notifications: U2_NOTIFS,
          total: 1,
          unreadCount: 1,
          unreadBySession: { "ses-z": 1 },
          limit: 50,
          offset: 0,
        };
      }
      return {
        ok: true,
        notifications: NOTIFS,
        total: 1,
        unreadCount: 1,
        unreadBySession: { "ses-a": 1 },
        limit: 50,
        offset: 0,
      };
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("ignores redelivered frames instead of double-counting", async () => {
    const { result } = renderHook(() => useNotifications());
    await waitFor(() => expect(result.current.unreadCount).toBe(1));
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    const es = FakeEventSource.instances[0];
    const bell = {
      notification: { id: "n-2", userId: "u-1", sessionId: "ses-b", kind: "reply", excerpt: "ack", readAt: null, createdAt: "2026-11-14T10:01:00Z" },
    };
    act(() => {
      es.emit("notification.created", bell);
    });
    expect(result.current.unreadCount).toBe(2);
    act(() => {
      es.emit("notification.created", bell);
    });
    // same id twice: list and counts stay put until the poller heals
    expect(result.current.unreadCount).toBe(2);
    expect(result.current.notifications).toHaveLength(2);
    expect(result.current.unreadBySession).toEqual({ "ses-a": 1, "ses-b": 1 });
  });

  it("opens no stream when anonymous or polling is off", async () => {
    authMock.session = null;
    const { unmount } = renderHook(() => useNotifications());
    await act(async () => {});
    expect(FakeEventSource.instances).toHaveLength(0);
    // signed out: no poll request whose 401 could clear a later session
    expect(apiMock.getNotifications).not.toHaveBeenCalled();
    unmount();
    authMock.session = { jwt: "test-jwt", email: "t@e.com", userId: "u-1" };
    const off = renderHook(() => useNotifications({ poll: false }));
    await act(async () => {});
    expect(FakeEventSource.instances).toHaveLength(0);
    off.unmount();
  });

  it("opens no unauthenticated stream when the ticket request fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: false }, { status: 401 })));
    const { result, unmount } = renderHook(() => useNotifications());
    await waitFor(() => expect(result.current.unreadCount).toBe(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(FakeEventSource.instances).toHaveLength(0);
    unmount();
  });

  it("tears down the stream and clears bells on sign-out, then reconnects on sign-in", async () => {
    const { result, rerender, unmount } = renderHook(() => useNotifications());
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    const first = FakeEventSource.instances[0];
    authMock.session = null;
    rerender();
    act(() => {
      notifyAuth();
    });
    expect(first.closed).toBe(true);
    expect(result.current.notifications).toHaveLength(0);
    expect(result.current.unreadCount).toBe(0);
    authMock.session = { jwt: "other-jwt", email: "o@e.com", userId: "u-2" };
    rerender();
    act(() => {
      notifyAuth();
    });
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
    expect(FakeEventSource.instances[1].closed).toBe(false);
    unmount();
  });

  it("discards an initial snapshot that resolves after the identity changes", async () => {
    const pending = deferred<unknown>();
    apiMock.getNotifications.mockImplementationOnce(() => pending.promise);
    const { result, rerender } = renderHook(() => useNotifications());

    authMock.session = { jwt: "other-jwt", email: "o@e.com", userId: "u-2" };
    rerender();
    act(() => {
      notifyAuth();
    });
    await act(async () => {
      pending.resolve({
        ok: true,
        notifications: NOTIFS,
        total: 1,
        unreadCount: 1,
        unreadBySession: { "ses-a": 1 },
        limit: 50,
        offset: 0,
      });
      await pending.promise;
    });

    expect(result.current.notifications).toHaveLength(1);
    // same id, but B's own snapshot won — A's stale payload never applied
    expect(result.current.notifications[0].userId).toBe("u-2");
    expect(result.current.unreadCount).toBe(1);
    expect(result.current.unreadBySession).toEqual({ "ses-z": 1 });
    expect(result.current.error).toBeNull();
  });

  it("discards refresh snapshots and errors from a previous identity", async () => {
    const { result, rerender } = renderHook(() => useNotifications());
    await waitFor(() => expect(result.current.unreadCount).toBe(1));
    const snapshot = deferred<unknown>();
    const failure = deferred<unknown>();
    apiMock.getNotifications
      .mockImplementationOnce(() => snapshot.promise)
      .mockImplementationOnce(() => failure.promise);
    let snapshotRefresh!: Promise<void>;
    let failedRefresh!: Promise<void>;
    act(() => {
      snapshotRefresh = result.current.refresh();
      failedRefresh = result.current.refresh();
    });

    authMock.session = { jwt: "other-jwt", email: "o@e.com", userId: "u-2" };
    rerender();
    act(() => {
      notifyAuth();
    });
    await act(async () => {
      snapshot.resolve({
        ok: true,
        notifications: NOTIFS,
        total: 1,
        unreadCount: 1,
        unreadBySession: { "ses-a": 1 },
        limit: 50,
        offset: 0,
      });
      failure.reject(new Error("old identity failure"));
      await Promise.all([snapshotRefresh, failedRefresh]);
    });

    expect(result.current.notifications).toHaveLength(1);
    expect(result.current.notifications[0].userId).toBe("u-2");
    expect(result.current.unreadCount).toBe(1);
    expect(result.current.unreadBySession).toEqual({ "ses-z": 1 });
    expect(result.current.error).toBeNull();
  });

  it("discards a markRead receipt that resolves after the identity changes", async () => {
    const pending = deferred<unknown>();
    apiMock.markNotificationRead.mockImplementationOnce(() => pending.promise);
    const { result, rerender } = renderHook(() => useNotifications());
    await waitFor(() => expect(result.current.unreadCount).toBe(1));

    let read!: Promise<void>;
    act(() => {
      read = result.current.markRead("n-1");
    });
    authMock.session = { jwt: "other-jwt", email: "o@e.com", userId: "u-2" };
    rerender();
    act(() => {
      notifyAuth();
    });
    // B's own same-id snapshot lands first — the receipt must not touch it
    await waitFor(() => expect(result.current.unreadBySession).toEqual({ "ses-z": 1 }));
    await act(async () => {
      pending.resolve({ ok: true });
      await read;
    });

    expect(apiMock.markNotificationRead).toHaveBeenCalledWith("n-1");
    expect(result.current.notifications).toHaveLength(1);
    expect(result.current.notifications[0].userId).toBe("u-2");
    expect(result.current.notifications[0].readAt).toBeNull();
    expect(result.current.unreadCount).toBe(1);
    expect(result.current.unreadBySession).toEqual({ "ses-z": 1 });
    expect(result.current.error).toBeNull();
  });

  it("refetches immediately when the identity changes", async () => {
    const { result, rerender } = renderHook(() => useNotifications());
    await waitFor(() => expect(result.current.unreadCount).toBe(1));
    const calls = apiMock.getNotifications.mock.calls.length;

    authMock.session = { jwt: "other-jwt", email: "o@e.com", userId: "u-2" };
    rerender();
    act(() => {
      notifyAuth();
    });

    // the tenant switch itself triggers a fetch — no 15s wait for B's snapshot
    await waitFor(() => expect(apiMock.getNotifications.mock.calls.length).toBeGreaterThan(calls));
    await waitFor(() => expect(result.current.unreadBySession).toEqual({ "ses-z": 1 }));
    expect(result.current.notifications).toHaveLength(1);
    // same bell id, but it is B's own data — nothing of A's survived
    expect(result.current.notifications[0].userId).toBe("u-2");
    expect(result.current.unreadCount).toBe(1);
    expect(result.current.error).toBeNull();
  });

  it("loads the first snapshot when polling and identity start together", async () => {
    authMock.session = null;
    const { result, rerender } = renderHook(({ poll }) => useNotifications({ poll }), {
      initialProps: { poll: false },
    });
    expect(apiMock.getNotifications).not.toHaveBeenCalled();

    authMock.session = { jwt: "new-jwt", email: "new@e.com", userId: "u-3" };
    rerender({ poll: true });
    act(() => {
      notifyAuth();
    });

    await waitFor(() => expect(result.current.unreadCount).toBe(1));
    expect(result.current.notifications).toHaveLength(1);
    expect(result.current.unreadBySession).toEqual({ "ses-a": 1 });
    expect(result.current.error).toBeNull();
  });
});
