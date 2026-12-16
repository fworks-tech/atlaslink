"use client";

import { Fragment, useEffect, useMemo, useRef, type ReactNode } from "react";
import type { BridgeEvent, Session } from "@/lib/types";
import type { RoomMember } from "@/lib/api";
import type { ReceiptState } from "@/hooks/useDeliveryReceipts";
import { Markdown } from "@/components/Markdown";
import {
  roomModel,
  type ChainNode,
  type RoomBadge,
  type RoomChip,
  type RoomPerson,
  type RoomTone,
  type RunStep,
} from "./roomModel";

const TONE_TEXT: Record<RoomTone, string> = {
  accent: "text-accent",
  gold: "text-gold",
  ok: "text-ok",
  danger: "text-danger",
  muted: "text-muted",
};

const TONE_CHIP: Record<RoomTone, string> = {
  accent: "border-accent/40 bg-accent/10 text-accent",
  gold: "border-gold/40 bg-gold/10 text-gold",
  ok: "border-ok/40 bg-ok/10 text-ok",
  danger: "border-danger/40 bg-danger/10 text-danger",
  muted: "border-line bg-line/40 text-muted",
};

const TONE_AVATAR: Record<RoomTone, string> = {
  accent: "bg-accent text-background",
  gold: "bg-gold text-background",
  ok: "bg-ok text-background",
  danger: "bg-danger text-background",
  muted: "bg-line text-foreground",
};

const RECEIPT_TICK: Record<ReceiptState, string> = {
  sending: "…",
  sent: "✓",
  delivered: "✓✓",
  failed: "!",
};

const RECEIPT_LABEL: Record<ReceiptState, string> = {
  sending: "sending",
  sent: "sent",
  delivered: "delivered",
  failed: "failed to send",
};

function Badge({ badge }: { badge: RoomBadge }) {
  return (
    <span
      className={`rounded-full border px-2 py-0.5 text-[10px] font-medium uppercase tracking-widest ${TONE_CHIP[badge.tone]}`}
    >
      {badge.label}
    </span>
  );
}

function Avatar({ person, tone }: { person: RoomPerson; tone: RoomTone }) {
  return (
    <span
      aria-hidden="true"
      className={`grid h-8 w-8 shrink-0 place-items-center rounded-full text-xs font-semibold ${TONE_AVATAR[tone]}`}
    >
      {person.initial}
    </span>
  );
}

function PersonCard({ person, tone }: { person: RoomPerson; tone: RoomTone }) {
  return (
    <li className="rounded-xl border border-line bg-surface/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Avatar person={person} tone={tone} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-1.5">
            <span className="text-sm font-medium text-foreground">{person.name}</span>
            {person.presence ? (
              <span className={`shrink-0 text-[11px] ${TONE_TEXT[tone]}`}>· {person.presence}</span>
            ) : null}
          </div>
          {person.detail ? <div className="truncate text-[11px] text-muted">{person.detail}</div> : null}
        </div>
        {person.badge ? <Badge badge={person.badge} /> : null}
      </div>
    </li>
  );
}

/** Labelled connector under a participant, mirroring the room diagram's
 * "asks" / "steers" edges into ATLAS. */
function PersonLink({ label }: { label: string }) {
  return (
    <li aria-hidden="true" className="flex items-center gap-2 py-1 pl-5">
      <span className="h-3 w-px bg-line" />
      <span className="rounded-full border border-line bg-raised/50 px-2 py-0.5 text-[10px] uppercase tracking-widest text-muted">
        {label}
      </span>
    </li>
  );
}

function StepRow({ step }: { step: RunStep }) {
  const active = step.state === "active";
  const failed = step.state === "failed";
  const done = step.state === "done";
  return (
    <li
      data-state={step.state}
      className={`flex items-center gap-3 rounded-lg px-2 py-1.5 ${active ? "bg-accent/10" : ""}`}
    >
      <span
        className={`grid h-6 w-6 place-items-center rounded-md border font-mono text-[11px] ${
          failed
            ? "border-danger/40 bg-danger/10 text-danger"
            : done
              ? "border-ok/40 bg-ok/10 text-ok"
              : active
              ? "border-accent/50 bg-accent/15 text-accent"
              : "border-line bg-line/40 text-muted"
        }`}
      >
        {String(step.n).padStart(2, "0")}
      </span>
      <span className={`text-sm ${done || active || failed ? "text-foreground" : "text-muted"}`}>{step.label}</span>
      {active ? <span className="ml-auto h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" /> : null}
    </li>
  );
}

function Chip({ chip }: { chip: RoomChip }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span className="text-[10px] uppercase tracking-widest text-muted">{chip.label}</span>
      <span className="rounded-full border border-line bg-raised/60 px-2 py-0.5 font-mono text-[11px] text-foreground">
        {chip.value}
      </span>
    </span>
  );
}

function ChainCard({ node }: { node: ChainNode }) {
  const tone: RoomTone = node.badge?.tone ?? "muted";
  const icon = node.kind === "tool" ? ">_" : node.kind === "human" ? "✓" : node.title.replace(/^the-/, "").slice(0, 1).toUpperCase();
  return (
    <li
      className={`rounded-xl border bg-surface/60 p-3 ${
        tone === "gold" ? "border-gold/40 shadow-[0_0_24px_-12px_var(--gold)]" : "border-line"
      }`}
    >
      <div className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className={`grid h-8 w-8 shrink-0 place-items-center rounded-md font-mono text-xs ${
            node.kind === "tool" ? "bg-line text-foreground" : TONE_AVATAR[tone]
          }`}
        >
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-foreground">{node.title}</div>
          {node.subtitle ? <div className="truncate text-[11px] text-muted">{node.subtitle}</div> : null}
        </div>
        {node.badge ? <Badge badge={node.badge} /> : null}
      </div>
    </li>
  );
}

/** One vertical edge with its relationship label, matching the labelled
 * connectors in the room diagram (delegates, calls, needs review…). */
function ChainLink({ label }: { label: string }) {
  return (
    <li className="flex items-center gap-2 py-1 pl-4" aria-hidden="true">
      <span className="h-4 w-px bg-line" />
      <span className="rounded-full border border-line bg-raised/50 px-2 py-0.5 text-[10px] uppercase tracking-widest text-muted">
        {label}
      </span>
    </li>
  );
}

const COMPOSER_COPY: Record<ComposerMode, { placeholder: string; label: string; submit: string }> = {
  reply: { placeholder: "Type your reply…", label: "Reply to Atlas", submit: "Send" },
  steer: { placeholder: "Redirect this session…", label: "Redirect this session", submit: "Steer" },
  chat: { placeholder: "Message the room...", label: "Message the room", submit: "Send" },
  followup: { placeholder: "Ask about this session…", label: "Ask about this session", submit: "Ask the room" },
};

export type ComposerMode = "reply" | "steer" | "chat" | "followup";

export interface RoomComposer {
  mode: ComposerMode;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  busy?: boolean;
  error?: string | null;
  onInterrupt?: () => void;
  onResume?: () => void;
  resumeBusy?: boolean;
  resumeError?: string | null;
}

export function RoomView({
  session,
  events,
  members,
  typing = [],
  assignReceipts,
  self,
  composer,
  composerNode,
  onApprove,
  onReject,
  onReply,
}: {
  session: Session | null;
  events: BridgeEvent[];
  members: RoomMember[];
  typing?: string[];
  assignReceipts?: (turns: Array<{ content: string; at?: string }>) => Map<number, ReceiptState>;
  self?: { id: string; name: string } | null;
  composer?: RoomComposer;
  /** extra composer under the contextual one (e.g. the mention-aware ChatComposer) */
  composerNode?: ReactNode;
  onApprove?: () => void;
  onReject?: () => void;
  /** reply target index is the turn's position in the original interaction order */
  onReply?: (target: { index: number; excerpt: string }) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const model = useMemo(() => roomModel({ session, events, members, self }), [session, events, members, self]);
  // keep each turn's original interaction index: parentId `m-{n}` and the
  // reply target address that order, not the sorted display order
  const turns = useMemo(() => {
    const sorted = (session?.interaction ?? []).map((turn, index) => ({ turn, index })).sort((a, b) => String(a.turn.at).localeCompare(String(b.turn.at)));
    // the parked question already owns the approval card — repeating it in the
    // thread would show the same words twice
    const parked = session?.nextStep?.prompt;
    const last = sorted.at(-1)?.turn;
    if (parked && last && last.role !== "user" && String(last.content ?? "") === parked) return sorted.slice(0, -1);
    return sorted;
  }, [session]);
  const receipts = useMemo(() => {
    if (!assignReceipts) return new Map<number, ReceiptState>();
    return assignReceipts(turns.map(({ turn }) => ({ content: String(turn.content ?? ""), ...(turn.at ? { at: String(turn.at) } : {}) })));
  }, [assignReceipts, turns]);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns.length, session?.sessionId]);

  // a live run can also park on a question — nextStep carries the same ask
  const awaiting = session?.status === "awaiting_input" || Boolean(session?.nextStep?.awaiting_input);
  const question = session?.question?.question ?? session?.nextStep?.prompt;

  return (
    <div className="flex min-h-0 flex-col gap-4" data-testid="room-view">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <span data-tour="presence" className="rounded-full border border-line bg-surface/60 px-3 py-1 text-xs text-foreground">
          {model.counts.humans} human{model.counts.humans === 1 ? "" : "s"} · {model.counts.agents} agent
          {model.counts.agents === 1 ? "" : "s"} in the room
        </span>
        <span className="inline-flex items-center gap-2 font-mono text-xs text-muted">
          <span className="h-1.5 w-1.5 rounded-full bg-ok" aria-hidden="true" />
          atlas://the-room
        </span>
      </header>

      <div className="grid min-h-0 gap-4 lg:grid-cols-[250px_minmax(0,1fr)_260px]">
        <aside aria-label="People in the room" className="order-2 min-w-0 space-y-4 lg:order-1">
          <ul className="space-y-2">
            {model.humans.map((p, i) => (
              <Fragment key={`human-${p.id}-${i}`}>
                <PersonCard person={p} tone="gold" />
                <PersonLink label={p.self ? "asks" : "steers"} />
              </Fragment>
            ))}
            {model.agents.map((p, i) => (
              <PersonCard key={`agent-${p.id}-${i}`} person={p} tone="accent" />
            ))}
          </ul>
          <div>
            <div className="mb-2 px-1 text-[10px] uppercase tracking-widest text-muted">The run, step by step</div>
            <ol className="space-y-0.5">
              {model.steps.map((s) => (
                <StepRow key={s.key} step={s} />
              ))}
            </ol>
          </div>
        </aside>

        <section
          aria-label="The room thread"
          className="order-1 flex min-h-[420px] min-w-0 flex-col overflow-hidden rounded-2xl border border-line bg-surface/70 lg:order-2"
        >
          <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3">
            <div className="min-w-0">
              <h2 className="truncate text-lg font-semibold tracking-tight text-foreground" style={{ fontFamily: "var(--font-display)" }}>
                the-room
              </h2>
              <p className="text-[11px] text-muted">one shared session</p>
            </div>
            <div className="flex -space-x-2" aria-hidden="true">
              {[...model.humans, ...model.agents].slice(0, 5).map((p, i) => (
                <span
                  key={`stack-${p.id}-${i}`}
                  className={`grid h-6 w-6 place-items-center rounded-full border border-background text-[10px] font-semibold ${
                    p.kind === "human" ? TONE_AVATAR.gold : TONE_AVATAR.accent
                  }`}
                >
                  {p.initial}
                </span>
              ))}
            </div>
            <span className={`ml-auto inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs ${TONE_CHIP[model.status.tone]}`}>
              <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
              {model.status.label}
            </span>
          </div>

          {session?.status === "failed" ? (
            <p role="alert" className="border-b border-danger/30 bg-danger/10 px-4 py-2 text-xs text-danger">
              This run failed: {session.error ?? "the agent stopped with an error — see the session record."}
            </p>
          ) : null}

          {model.chips.length > 0 ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-4 py-2">
              {model.chips.map((c) => (
                <Chip key={c.label} chip={c} />
              ))}
            </div>
          ) : null}

          <div ref={listRef} data-tour="thread" className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3" data-testid="room-turns">
            {turns.length === 0 ? <p className="text-xs text-muted">No turns yet. Hand the room a task.</p> : null}
            {turns.map(({ turn: t, index: origIndex }, i) => {
              const isUser = t.role === "user";
              const receipt = isUser ? receipts.get(i) : undefined;
              const parentMatch = typeof t.parentId === "string" ? /^m-(\d+)$/.exec(t.parentId) : null;
              const parentIdx = parentMatch ? parseInt(parentMatch[1], 10) : null;
              const allTurns = session?.interaction ?? [];
              const parent = parentIdx !== null && parentIdx >= 0 && parentIdx < allTurns.length && parentIdx !== origIndex ? allTurns[parentIdx] : undefined;
              // humans answer to a name: the signed-in user is "you", another
              // member resolves through the roster before falling back to the id
              const rosterName = t.authorId ? members.find((m) => m.id === t.authorId)?.name : undefined;
              const name = isUser
                ? !t.authorId || t.authorId === self?.id
                  ? "you"
                  : (rosterName ?? t.authorId.slice(0, 8))
                : t.member && t.member !== "atlas"
                  ? t.member
                  : "ATLAS";
              const isRootAgent = !isUser && (t.member === undefined || t.member === "atlas");
              return (
                <article key={`${t.at}-${i}`} data-testid="room-turn" className="flex gap-2">
                  <span
                    aria-hidden="true"
                    className={`mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full text-[11px] font-semibold ${
                      isUser ? TONE_AVATAR.gold : TONE_AVATAR.accent
                    }`}
                  >
                    {name.replace(/^the-/, "").slice(0, 1).toUpperCase()}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium text-foreground">{name}</span>
                      <span className="rounded border border-line px-1.5 py-0.5 text-[9px] uppercase tracking-widest text-muted">
                        {isUser ? "human" : "agent"}
                      </span>
                      {isRootAgent ? <span className="text-[11px] text-muted">root</span> : null}
                      {receipt ? (
                        <span
                          className={`ml-auto font-mono text-[11px] ${receipt === "failed" ? "text-danger" : "text-muted"}`}
                          aria-label={`message ${RECEIPT_LABEL[receipt]}`}
                        >
                          {RECEIPT_TICK[receipt]} {RECEIPT_LABEL[receipt]}
                        </span>
                      ) : null}
                    </div>
                    {parent ? (
                      <div className="mt-1 truncate rounded bg-line/60 px-2 py-0.5 text-[11px] text-muted" title={String(parent.content ?? "")}>
                        ↳ {String(parent.content ?? "").slice(0, 80)}
                      </div>
                    ) : null}
                    <Markdown text={String(t.content ?? "")} className="mt-1 text-sm leading-relaxed text-foreground" />
                    {onReply && isUser ? (
                      <button
                        type="button"
                        onClick={() => onReply({ index: origIndex, excerpt: String(t.content ?? "").slice(0, 80) })}
                        aria-label={`Reply to message ${origIndex + 1}`}
                        className="mt-1 text-[11px] text-muted transition-colors hover:text-accent"
                      >
                        ↳ reply
                      </button>
                    ) : null}
                  </div>
                </article>
              );
            })}

            {awaiting && question ? (
              <div className="rounded-xl border border-gold/50 bg-gold/5 p-3" data-testid="room-approval" data-tour="approval">
                <div className="text-[10px] uppercase tracking-widest text-gold">● Atlas asks · waiting on you</div>
                <p className="mt-1 text-sm text-foreground">{question}</p>
                {session?.question?.context ? <p className="mt-1 text-xs text-muted">{session.question.context}</p> : null}
                <div className="mt-3 flex gap-2">
                  <button
                    type="button"
                    disabled={composer?.busy}
                    onClick={() => onApprove?.()}
                    className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-background transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    approve
                  </button>
                  <button
                    type="button"
                    disabled={composer?.busy}
                    onClick={() => onReject?.()}
                    className="rounded-lg border border-line px-3 py-1.5 text-xs text-muted transition-colors hover:text-foreground disabled:opacity-50"
                  >
                    reject
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          {typing.length > 0 ? (
            <div className="px-4 pb-1 text-[11px] text-muted" role="status" aria-live="polite" data-testid="typing-indicator">
              {typing.length === 1 ? `${typing[0]} is typing…` : `${typing.slice(0, -1).join(", ")} and ${typing.slice(-1)} are typing…`}
            </div>
          ) : null}

          {composer || composerNode ? (
            <div className="border-t border-line px-3 py-2">
              {composer ? (
                <>
              {composer.mode === "followup" ? (
                <p className="mb-2 text-xs text-muted">
                  This session has ended{session ? ` (${session.status})` : ""}. Ask about it and the same member answers in a
                  linked follow-up, or resume it as-is.
                </p>
              ) : null}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  composer.onSubmit();
                }}
                className="flex flex-col gap-2 sm:flex-row sm:items-center"
              >
                <input
                  value={composer.value}
                  onChange={(e) => composer.onChange(e.target.value)}
                  placeholder={COMPOSER_COPY[composer.mode].placeholder}
                  aria-label={COMPOSER_COPY[composer.mode].label}
                  className="min-w-0 flex-1 bg-transparent px-2 py-1.5 text-base text-foreground placeholder:text-muted focus:outline-none sm:text-sm"
                />
                {composer.mode === "steer" ? (
                  <>
                    <button
                      type="submit"
                      disabled={composer.busy || !composer.value.trim()}
                      className="min-h-[44px] rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-background disabled:opacity-50"
                    >
                      Steer
                    </button>
                    <button
                      type="button"
                      onClick={() => composer.onInterrupt?.()}
                      disabled={composer.busy}
                      className="min-h-[44px] rounded-lg border border-danger/40 px-4 py-2 text-sm text-danger disabled:opacity-50"
                    >
                      Interrupt
                    </button>
                  </>
                ) : composer.mode === "followup" ? (
                  <>
                    <button
                      type="submit"
                      disabled={composer.busy || !composer.value.trim()}
                      className="min-h-[44px] rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-background disabled:opacity-50"
                    >
                      Ask the room
                    </button>
                    <button
                      type="button"
                      onClick={() => composer.onResume?.()}
                      disabled={composer.resumeBusy}
                      className="min-h-[44px] rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-background disabled:opacity-50"
                    >
                      {composer.resumeBusy ? "Resuming…" : "Resume this session"}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="submit"
                      disabled={composer.busy || !composer.value.trim()}
                      className="min-h-[44px] rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-background disabled:opacity-50"
                    >
                      {COMPOSER_COPY[composer.mode].submit}
                    </button>
                    <button
                      type="button"
                      aria-label="Send message"
                      disabled={composer.busy || !composer.value.trim()}
                      onClick={() => composer.onSubmit()}
                      className="hidden min-h-[44px] w-11 items-center justify-center rounded-full bg-raised text-foreground transition-colors hover:bg-accent hover:text-background disabled:opacity-40 sm:inline-flex"
                    >
                      →
                    </button>
                  </>
                )}
              </form>
              {composer.error ? (
                <div role="alert" className="mt-1 text-[11px] text-danger">
                  {composer.error}
                </div>
              ) : null}
              {composer.resumeError ? (
                <div role="alert" className="mt-1 text-[11px] text-danger">
                  {composer.resumeError}
                </div>
              ) : null}
                </>
              ) : null}
              {composerNode ? <div className="mt-2">{composerNode}</div> : null}
            </div>
          ) : null}
        </section>

        <aside aria-label="Run chain" className="order-3 hidden min-w-0 lg:block">
          <ol className="space-y-0">
            {model.chain.nodes.map((node, i) => (
              <div key={node.id}>
                <ChainLink label={model.chain.links[i] ?? "then"} />
                <ChainCard node={node} />
              </div>
            ))}
          </ol>
        </aside>
      </div>

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-xs text-muted">
        <span>
          {model.counts.total} in the room{model.counts.cost ? ` · ${model.counts.cost}` : ""}
        </span>
        <span className={`font-mono ${TONE_TEXT[model.status.tone]}`}>{model.outcome}</span>
      </footer>
    </div>
  );
}
