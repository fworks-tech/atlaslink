import type { SessionStatus } from "@/lib/types";
import { Badge } from "@/components/ui";
import type { Tone } from "@/design/tokens";

/** A parked ask is the one status that waits on a human — it gets the gold. */
const TONE: Record<SessionStatus, Tone> = {
  queued: "warn",
  running: "accent",
  awaiting_input: "gold",
  succeeded: "ok",
  failed: "danger",
  cancelled: "neutral",
};

const LABEL: Record<SessionStatus, string> = {
  queued: "queued",
  running: "running",
  awaiting_input: "waiting on you",
  succeeded: "succeeded",
  failed: "failed",
  cancelled: "cancelled",
};

export function StatusBadge({ status, compact = false }: { status: SessionStatus; compact?: boolean }) {
  return (
    <Badge tone={TONE[status]} dot={!compact} title={`session ${status}`}>
      {LABEL[status]}
    </Badge>
  );
}
