import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useProjects } from "./useProjects";
import { saveAuth } from "@/lib/auth";

describe("useProjects", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    window.localStorage.removeItem("atlaslink:auth:jwt");
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("loads projects on mount and handles cancellation", async () => {
    const projects = [{ id: "proj-1", name: "alpha", createdAt: new Date().toISOString() }];
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, projects }), { status: 200, headers: { "Content-Type": "application/json" } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ) as any;

    const { result, unmount } = renderHook(() => useProjects());
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.projects).toEqual(projects);
    expect(result.current.error).toBeNull();
    unmount();
    // no state update after unmount — cancelled flag prevents it
    expect(result.current.projects).toEqual(projects);
  });

  it("addProject prepends and handles error", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, projects: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, project: { id: "proj-2", name: "beta", createdAt: new Date().toISOString() } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ) as any;

    const { result } = renderHook(() => useProjects());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      const p = await result.current.addProject("beta");
      expect(p?.name).toBe("beta");
    });
    expect(result.current.projects[0].name).toBe("beta");

    // error path
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ error: "boom" }), { status: 500 })) as any;
    await act(async () => {
      const p = await result.current.addProject("fail");
      expect(p).toBeNull();
    });
    expect(result.current.error).toMatch(/boom|failed/);
  });

  it("discards a listing started for the previous identity", async () => {
    const A = [{ id: "proj-a", name: "alpha", createdAt: new Date().toISOString() }];
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    let resolveList!: (res: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      resolveList = resolve;
    });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ ok: true, projects: A }))
      .mockImplementationOnce(() => pending) as never;

    saveAuth("tenant-a", "a@e.com", "u-a");
    const { result } = renderHook(() => useProjects());
    await waitFor(() => expect(result.current.loading).toBe(false));

    let ensure!: Promise<void>;
    act(() => {
      ensure = result.current.ensureInbox();
    });

    act(() => {
      saveAuth("tenant-b", "b@e.com", "u-b");
    });
    expect(result.current.projects).toEqual([]);

    await act(async () => {
      resolveList(json({ ok: true, projects: A }));
      await ensure;
    });
    // tenant A's late listing never reaches tenant B's sidebar
    expect(result.current.projects).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  it("creates the inbox when other projects exist but the inbox is missing", async () => {
    const alpha = { id: "proj-alpha", name: "alpha", createdAt: new Date().toISOString() };
    const inbox = { id: "proj-inbox", name: "inbox", createdAt: new Date().toISOString() };
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ ok: true, projects: [alpha] }))
      .mockResolvedValueOnce(json({ ok: true, projects: [alpha] }))
      .mockResolvedValueOnce(json({ ok: true, project: inbox })) as never;

    const { result } = renderHook(() => useProjects());
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.ensureInbox();
    });
    expect(result.current.projects).toEqual([alpha, inbox]);
  });

  it("keeps the loaded projects when inbox provisioning fails", async () => {
    const alpha = { id: "proj-alpha", name: "alpha", createdAt: new Date().toISOString() };
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ ok: true, projects: [alpha] }))
      .mockResolvedValueOnce(json({ ok: true, projects: [alpha] }))
      .mockResolvedValueOnce(json({ ok: false, error: "boom" }, 500)) as never;

    const { result } = renderHook(() => useProjects());
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.ensureInbox();
    });
    expect(result.current.projects).toEqual([alpha]);
    expect(result.current.error).toBeNull();
    expect(result.current.inboxError).not.toBeNull();
  });

  it("provisions the inbox once for concurrent callers", async () => {
    const inbox = { id: "proj-inbox", name: "inbox", createdAt: new Date().toISOString() };
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ ok: true, projects: [] }))
      .mockResolvedValueOnce(json({ ok: true, projects: [] }))
      .mockResolvedValueOnce(json({ ok: true, project: inbox })) as never;

    const { result } = renderHook(() => useProjects());
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await Promise.all([result.current.ensureInbox(), result.current.ensureInbox()]);
    });
    expect(result.current.projects).toEqual([inbox]);
    // second caller returns on the claim instead of creating another inbox
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
  });

  it("does not resurrect projects the provisioning listing no longer returns", async () => {
    const alpha = { id: "proj-alpha", name: "alpha", createdAt: new Date().toISOString() };
    const inbox = { id: "proj-inbox", name: "inbox", createdAt: new Date().toISOString() };
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    // alpha was deleted server-side after the mount listing: the ensure
    // listing omits it and provisioning must not bring it back from prev
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ ok: true, projects: [alpha] }))
      .mockResolvedValueOnce(json({ ok: true, projects: [] }))
      .mockResolvedValueOnce(json({ ok: true, project: inbox })) as never;

    const { result } = renderHook(() => useProjects());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      await result.current.ensureInbox();
    });
    expect(result.current.projects).toEqual([inbox]);
  });

  it("retains a project added locally while the provisioning listing is in flight", async () => {
    const alpha = { id: "proj-alpha", name: "alpha", createdAt: new Date().toISOString() };
    const beta = { id: "proj-beta", name: "beta", createdAt: new Date().toISOString() };
    const inbox = { id: "proj-inbox", name: "inbox", createdAt: new Date().toISOString() };
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    let resolveListing!: (res: Response) => void;
    const listing = new Promise<Response>((resolve) => {
      resolveListing = resolve;
    });
    // dispatch by request instead of a fragile call-order queue: the
    // provisioning listing is the second GET and stays pending on purpose
    let getCount = 0;
    globalThis.fetch = vi.fn(async (_url: unknown, init?: { method?: string; body?: string }) => {
      if (init?.method === "POST") {
        const body = JSON.parse(init.body ?? "{}") as { name: string };
        return json({ ok: true, project: body.name === "beta" ? beta : inbox });
      }
      getCount += 1;
      return getCount === 2 ? listing : json({ ok: true, projects: [alpha] });
    }) as never;

    const { result } = renderHook(() => useProjects());
    await waitFor(() => expect(result.current.loading).toBe(false));
    let ensurePromise!: Promise<void>;
    act(() => {
      ensurePromise = result.current.ensureInbox();
    });
    await act(async () => {
      await result.current.addProject("beta");
    });
    await act(async () => {
      resolveListing(json({ ok: true, projects: [alpha] }));
      await ensurePromise;
    });
    expect(result.current.projects).toEqual([alpha, beta, inbox]);
  });
});
