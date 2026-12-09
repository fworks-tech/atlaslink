"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchStreamTicket, getNotifications, markNotificationRead } from "@/lib/api";
import type { Notification } from "@/lib/types";
import { loadAuth, subscribeAuth } from "@/lib/auth";

const POLL_INTERVAL_MS = 15000;

/**
 * In-app bells (Phase B): REST snapshot + live `notification.created` frames.
 * The live stream mirrors useEvents — A3 ticket straight to the API host when
 * configured, BFF proxy fallback otherwise (EventSource cannot set the auth
 * header, hence the ticket query). Polling is the truth for counts: a missed
 * frame cannot strand a stale badge.
 */
export function useNotifications({ poll = true }: { poll?: boolean } = {}) {
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [unreadBySession, setUnreadBySession] = useState<Record<string, number>>({});
  const [error, setError] = useState<string | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const identityGeneration = useRef(0);
  // mirror for read-then-update without impure updaters (StrictMode-safe)
  const notificationsRef = useRef<Notification[]>([]);
  useEffect(() => {
    notificationsRef.current = notifications;
  }, [notifications]);

  const applySnapshot = useCallback((res: { notifications: Notification[]; unreadCount: number; unreadBySession: Record<string, number> }) => {
    notificationsRef.current = res.notifications;
    setNotifications(res.notifications);
    setUnreadCount(res.unreadCount);
    setUnreadBySession(res.unreadBySession);
    setError(null);
  }, []);

  const refresh = useCallback(async () => {
    const generation = identityGeneration.current;
    try {
      const res = await getNotifications();
      if (generation === identityGeneration.current) applySnapshot(res);
    } catch (err) {
      // keep the last good bells, never blank
      if (generation === identityGeneration.current) {
        setError(err instanceof Error ? err.message : "failed to load notifications");
      }
    }
  }, [applySnapshot]);

  const [identity, setIdentity] = useState<string | null>(() => loadAuth()?.jwt ?? null);
  const previousIdentity = useRef(identity);

  useEffect(() => {
    // subscribe before reading: a sign-in between the initializer and this
    // effect would otherwise be missed until the next auth change
    const sync = () => setIdentity(loadAuth()?.jwt ?? null);
    const unsubscribe = subscribeAuth(sync);
    sync();
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (previousIdentity.current === identity) return;
    previousIdentity.current = identity;
    identityGeneration.current += 1;
    notificationsRef.current = [];
    setNotifications([]);
    setUnreadCount(0);
    setUnreadBySession({});
    setError(null);
  }, [identity]);

  useEffect(() => {
    // signed out: no request, so a late 401 cannot clear a newer session
    if (!poll || !identity) return;
    let cancelled = false;
    const generation = identityGeneration.current;
    void (async () => {
      try {
        const res = await getNotifications();
        if (!cancelled && generation === identityGeneration.current) applySnapshot(res);
      } catch (err) {
        if (!cancelled && generation === identityGeneration.current) {
          setError(err instanceof Error ? err.message : "failed to load notifications");
        }
      }
    })();
    const timer = setInterval(() => {
      if (!cancelled) void refresh();
    }, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [poll, identity, refresh, applySnapshot]);

  // live bells: prepend + bump counts without a REST round-trip.
  // The stream follows the signed-in identity: sign-out closes it, sign-in
  // reconnects, and anonymous visitors never open a doomed 401 stream.
  useEffect(() => {
    if (!poll || !identity) return;
    let cancelled = false;
    const url = (ticket: string): string => {
      const directBase = process.env.NEXT_PUBLIC_ATLASLINK_API_URL?.replace(/\/$/, "");
      const base = directBase ? `${directBase}/v1/notifications/stream` : "/api/notifications/stream";
      return `${base}?ticket=${encodeURIComponent(ticket)}`;
    };
    const listen = (streamUrl: string): void => {
      if (cancelled) return;
      const es = new EventSource(streamUrl);
      esRef.current = es;
      es.addEventListener("notification.created", (msg) => {
        try {
          const body = JSON.parse(msg.data) as { notification?: Notification };
          if (body.notification && typeof body.notification.id === "string") {
            const n = body.notification;
            // redelivered frames must not double-count: bump only new ids
            if (notificationsRef.current.some((p) => p.id === n.id)) return;
            notificationsRef.current = [n, ...notificationsRef.current].slice(0, 50);
            setNotifications(notificationsRef.current);
            setUnreadCount((c) => c + 1);
            setUnreadBySession((prev) => ({ ...prev, [n.sessionId]: (prev[n.sessionId] ?? 0) + 1 }));
          }
        } catch {
          // malformed frame — the poller heals counts within 15s
        }
      });
      es.onerror = () => {
        es.close();
        esRef.current = null;
      };
    };
    const session = loadAuth();
    if (!session?.jwt) return;
    void (async () => {
      try {
        const ticket = await fetchStreamTicket(session.jwt);
        if (cancelled) return;
        listen(url(ticket));
      } catch {
        // Polling remains the source of truth when a live ticket is unavailable.
      }
    })();
    return () => {
      cancelled = true;
      esRef.current?.close();
      esRef.current = null;
    };
  }, [poll, identity]);

  const markRead = useCallback(async (id: string) => {
    const generation = identityGeneration.current;
    try {
      await markNotificationRead(id);
    } catch {
      return; // 404 (another user's bell) or offline — poller heals on next tick
    }
    // a tenant switch mid-flight clears the list: never apply A's receipt to B
    if (generation !== identityGeneration.current) return;
    const target = notificationsRef.current.find((n) => n.id === id);
    const alreadyRead = target?.readAt !== null;
    setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, readAt: new Date().toISOString() } : n)));
    if (target && !alreadyRead) {
      const sid = target.sessionId;
      setUnreadCount((c) => Math.max(0, c - 1));
      setUnreadBySession((prev) => {
        const next = { ...prev };
        if ((next[sid] ?? 0) <= 1) delete next[sid];
        else next[sid] -= 1;
        return next;
      });
    }
  }, []);

  return { notifications, unreadCount, unreadBySession, error, refresh, markRead };
}
