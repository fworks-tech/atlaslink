"use client";

import { useSyncExternalStore } from "react";
import { loadAuth, clearAuth, subscribeAuth, type AuthSession } from "@/lib/auth";

/** Auth state synced to the stored JWT. useSyncExternalStore keeps SSR and the browser snapshot aligned. */
export function useAuth(): { session: AuthSession | null; signOut: () => void } {
  const session = useSyncExternalStore(subscribeAuth, loadAuth, () => null);
  return { session, signOut: clearAuth };
}
