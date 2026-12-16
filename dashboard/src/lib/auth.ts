"use client";

// Browser-side JWT session for the dashboard (spec: docs/spec/auth-app-flow.md).
// The token is stored unverified client-side — the daemon is the verifier; the
// BFF requires and forwards the browser bearer on protected routes.

export interface AuthSession {
  jwt: string;
  email: string;
  userId: string;
  displayName?: string;
}

const AUTH_KEY = "atlaslink:auth:jwt";
let cachedRaw: string | null | undefined;
let cachedSession: AuthSession | null = null;

function isAuthSession(value: unknown): value is AuthSession {
  if (typeof value !== "object" || value === null) return false;
  const s = value as { jwt?: unknown; email?: unknown; userId?: unknown };
  return typeof s.jwt === "string" && s.jwt.length > 0 && typeof s.email === "string" && s.email.length > 0 && typeof s.userId === "string" && s.userId.length > 0;
}

function isStorageAvailable(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
  } catch {
    return false;
  }
}

export function loadAuth(): AuthSession | null {
  if (!isStorageAvailable()) return null;
  try {
    const raw = window.localStorage.getItem(AUTH_KEY);
    if (raw === cachedRaw) return cachedSession;
    cachedRaw = raw;
    if (raw === null) { cachedSession = null; return cachedSession; }
    const parsed: unknown = JSON.parse(raw);
    cachedSession = isAuthSession(parsed) ? parsed : null;
    return cachedSession;
  } catch {
    // malformed stored data must not leave the previous session readable;
    // drop the raw cache too or the next good read keeps returning the
    // cached null for a value that is actually valid again
    cachedSession = null;
    cachedRaw = undefined;
    return null;
  }
}

export function saveAuth(jwt: string, email: string, userId: string, displayName?: string): void {
  if (!isStorageAvailable()) return;
  try {
    const value = JSON.stringify({ jwt, email, userId, ...(displayName ? { displayName } : {}) });
    window.localStorage.setItem(AUTH_KEY, value);
    cachedRaw = value;
    cachedSession = { jwt, email, userId, ...(displayName ? { displayName } : {}) };
    notify();
  } catch {
    // a blocked store must not break the login flow — the session just won't persist
  }
}

export function clearAuth(): void {
  if (!isStorageAvailable()) return;
  try {
    window.localStorage.removeItem(AUTH_KEY);
    cachedRaw = null;
    cachedSession = null;
    notify();
  } catch {
    // same contract as saveAuth: never throw on storage access
  }
}

const CHANGE_EVENT = "atlaslink:auth-changed";

function notify(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function subscribeAuth(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(CHANGE_EVENT, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(CHANGE_EVENT, listener);
    window.removeEventListener("storage", listener);
  };
}
