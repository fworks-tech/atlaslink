"use client";

import { useEffect, useRef, useState } from "react";
import type { BridgeEvent } from "@/lib/types";
import { loadAuth, subscribeAuth } from "@/lib/auth";
import { fetchStreamTicket } from "@/lib/api";

export type ConnectionState = "connecting" | "connected" | "disconnected";

/** Event types the bridge emits; we register a listener per named type. */
const EVENT_TYPES = [
  "session.created",
  "session.running",
  "session.succeeded",
  "session.failed",
  "session.cancelled",
  "session.awaiting_input",
  "session.user_reply",
  "session.parked",
  "session.message",
  "session.steer",
  "run.started",
  "run.finished",
  "run.failed",
  "reasoning",
  "tool.called",
  "tool.result",
  "tool.denied",
  "decision.recorded",
  "provenance.recorded",
  "session.typing",
  "bridge.gap",
  "bridge.shutdown",
] as const;

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;
const MAX_BUFFERED_EVENTS = 200;
const MAX_BUFFERED_TYPING = 20;
const LAST_EVENT_ID_KEY = "atlaslink:lastEventId";

/** Ephemeral typing heartbeat — live-only, never persisted or replayed. */
export interface TypingSignal {
  sessionId: string;
  name: string;
  typing: boolean;
  at: number;
}

/**
 * Subscribes to the daemon's global SSE stream with a short-lived ticket,
 * directly or through the same-origin BFF. Reconnection is managed manually so
 * the state is observable: onerror closes the stream, backs off exponentially
 * with jitter (1s → 2s → 4s … capped at 30s + random(0–1s)), and reconnects. The
 * last received eventId is persisted to sessionStorage so reconnections resume
 * cleanly via Last-Event-ID. `connection` drives the sidebar indicator.
 */
export function useEvents({ enabled = true }: { enabled?: boolean } = {}) {
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [identity, setIdentity] = useState<string | null>(() => loadAuth()?.jwt ?? null);
  const [events, setEvents] = useState<BridgeEvent[]>([]);
  // typing rides the same stream but stays out of the event buffer — a
  // heartbeat every few seconds must not evict real session events
  const [sessionTyping, setSessionTyping] = useState<TypingSignal[]>([]);
  const attempt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const lastEventId = useRef<string | null>(null);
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
    setEvents([]);
    setSessionTyping([]);
    lastEventId.current = null;
    try {
      sessionStorage.removeItem(LAST_EVENT_ID_KEY);
    } catch {
      // A blocked store must not prevent identity cleanup.
    }
  }, [identity]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    const onFrame = (raw: string): void => {
      try {
        const event = JSON.parse(raw) as BridgeEvent;
        if (event.type === "session.typing") {
          const signal = event as unknown as { sessionId?: unknown; name?: unknown; typing?: unknown; at?: unknown };
          if (typeof signal.sessionId === "string" && typeof signal.typing === "boolean") {
            const at = typeof signal.at === "string" ? Date.parse(signal.at) : Date.now();
            const entry: TypingSignal = {
              sessionId: signal.sessionId,
              name: typeof signal.name === "string" && signal.name.length > 0 ? signal.name : "anonymous",
              typing: signal.typing,
              at: Number.isNaN(at) ? Date.now() : at,
            };
            setSessionTyping((prev) => [...prev.slice(-(MAX_BUFFERED_TYPING - 1)), entry]);
          }
          return;
        }
        if ("eventId" in event && typeof event.eventId === "number") {
          lastEventId.current = String(event.eventId);
          try {
            sessionStorage.setItem(LAST_EVENT_ID_KEY, String(event.eventId));
          } catch {
            // sessionStorage unavailable (private mode) — resume still works via EventSource default
          }
        }
        setEvents((prev) => [...prev.slice(-(MAX_BUFFERED_EVENTS - 1)), event]);
      } catch {
        // comment frames (": keep-alive", ": ping") carry no data — not events
      }
    };

    const connect = (): void => {
      setConnection("connecting");
      let savedId = lastEventId.current;
      if (savedId === null) {
        try {
          savedId = sessionStorage.getItem(LAST_EVENT_ID_KEY);
        } catch {
          savedId = null;
        }
      }

      const openStream = (url: string): void => {
        if (cancelled) return;
        const es = new EventSource(url);
        esRef.current = es;
        for (const type of EVENT_TYPES) es.addEventListener(type, (msg) => onFrame(msg.data));
        es.addEventListener("message", (msg) => onFrame(msg.data));
        es.onopen = () => {
          attempt.current = 0;
          setConnection("connected");
        };
        es.onerror = () => {
          es.close();
          esRef.current = null;
          if (cancelled) return;
          const delay = Math.min(RECONNECT_BASE_MS * 2 ** attempt.current, RECONNECT_MAX_MS);
          attempt.current += 1;
          setConnection("disconnected");
          timer.current = setTimeout(connect, delay);
        };
      };

      const scheduleReconnect = (): void => {
        if (cancelled) return;
        setConnection("disconnected");
        const delay = Math.min(RECONNECT_BASE_MS * 2 ** attempt.current, RECONNECT_MAX_MS);
        attempt.current += 1;
        timer.current = setTimeout(connect, delay);
      };

      // EventSource cannot attach the browser JWT. Every stream therefore uses
      // a short-lived ticket, direct to the API host when configured or through
      // the same-origin BFF. A failed ticket request must not fall back to an
      // unauthenticated identity.
      if (!identity) {
        setConnection("disconnected");
        return;
      }
      const directBase = process.env.NEXT_PUBLIC_ATLASLINK_API_URL?.replace(/\/$/, "");
      void (async () => {
        try {
          const ticket = await fetchStreamTicket(identity);
          if (cancelled) return;
          const query = savedId
            ? `ticket=${encodeURIComponent(ticket)}&lastEventId=${encodeURIComponent(savedId)}`
            : `ticket=${encodeURIComponent(ticket)}`;
          const base = directBase ? `${directBase}/v1/events` : "/api/events";
          openStream(`${base}?${query}`);
        } catch {
          scheduleReconnect();
        }
      })();
    };

    connect();
    return () => {
      cancelled = true;
      if (timer.current) clearTimeout(timer.current);
      esRef.current?.close();
      esRef.current = null;
    };
  }, [enabled, identity]);

  return { connection, events, sessionTyping };
}
