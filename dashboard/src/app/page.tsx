import Link from "next/link";
import { IconEye, IconGitFork, IconShieldCheck, IconWallet } from "@tabler/icons-react";
import FadeIn from "@/components/FadeIn";

/**
 * Marketing surface for visitors — the app lives at /atlas (spec:
 * docs/spec/auth-app-flow.md). Atlas identity: deep navy, violet + gold,
 * Space Grotesk display type, the giant watermark, and a demo video of a
 * real hand-off to the room as the hero. Deliberately NOT agenthood-site's
 * structure: no stats bar, no members grid, no 3-step "how it works".
 */

const collab = [
  {
    title: "One room, one run",
    body: "Humans and agents share one live session. You see presence, typing, and receipts as they happen.",
  },
  {
    title: "Steer mid-flight",
    body: "Redirect a running session without killing it, rewrite a queued prompt, or interrupt entirely. The room reacts instantly.",
  },
  {
    title: "Approval gates keep you in the loop",
    body: "When the room needs a decision, it waits. Approve, reject, or reply in place.",
  },
];

const evidence = [
  { icon: IconEye, label: "Live room", desc: "sessions, members, reasoning and tools as one shared flow" },
  { icon: IconShieldCheck, label: "Human-in-the-loop", desc: "approval gates are part of the protocol, not a plugin" },
  { icon: IconGitFork, label: "Your providers", desc: "per-session provider and model picks, fast-failed if unknown" },
  { icon: IconWallet, label: "Costs by agent and day", desc: "LLM spend rolled up per agent, per day" },
];

export default function LandingPage() {
  return (
    <main className="font-sans">
      {/* Hero — watermark + display type + demo video */}
      <section>
        <div className="mx-auto max-w-6xl px-6 pb-16 pt-14 sm:pt-20">
          <div className="grid items-center gap-10 lg:grid-cols-[1fr_1.15fr]">
            <FadeIn>
              <span className="mb-5 inline-block rounded-full border border-gold/40 px-3 py-1 text-xs uppercase tracking-widest text-gold">
                humans + agents · one room · live
              </span>
              <h1
                className="text-5xl font-semibold leading-[1.05] tracking-tight text-foreground sm:text-6xl"
                style={{ fontFamily: "var(--font-display)" }}
              >
                Ask Atlas.
                <br />
                <span className="text-muted">Together, live.</span>
              </h1>
              <p className="mt-5 max-w-md text-lg leading-relaxed text-muted">
                Bring people and AI agents into one shared session.
                Hand off work, watch it happen, step in when it counts.
              </p>
              <p className="mt-3 max-w-md text-sm leading-relaxed text-muted">
                An experimental proof of concept built on{" "}
                <Link
                  href="https://github.com/fworks-tech/agenthood"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline decoration-accent/50 underline-offset-2 hover:text-foreground"
                >
                  Agenthood
                </Link>
                .
              </p>
              <div className="mt-8 flex flex-wrap items-center gap-3">
                <Link
                  href="/login?next=/atlas"
                  className="inline-block rounded-lg bg-accent px-6 py-3 text-sm font-semibold text-background transition-transform hover:-translate-y-0.5"
                >
                  Sign in to open Atlas
                </Link>
                <Link
                  href="/login?next=/atlas"
                  className="inline-block rounded-lg border border-line px-6 py-3 text-sm font-medium text-foreground transition-colors hover:border-accent/40"
                >
                  My Atlas · sign in
                </Link>
              </div>
            </FadeIn>

            <FadeIn delay={150}>
              <video
                data-testid="hero-video"
                className="w-full rounded-2xl border border-line shadow-lg"
                src="/hand-it-to-the-room.mp4"
                autoPlay
                muted
                loop
                playsInline
                aria-label="Demo video: handing a task to the shared room"
              />
            </FadeIn>
          </div>
        </div>
      </section>

      {/* The room — what live collaboration means here */}
      <FadeIn>
        <section className="border-y border-line bg-surface/40">
          <div className="mx-auto max-w-6xl px-6 py-16">
            <h2
              className="mb-3 text-3xl font-semibold text-foreground"
              style={{ fontFamily: "var(--font-display)" }}
            >
              The room, not the queue.
            </h2>
            <p className="mb-10 max-w-2xl leading-relaxed text-muted">
              Work alongside agents in a shared live session. See activity as it
              happens and step in when a decision is needed.
            </p>
            <div className="grid gap-5 md:grid-cols-3">
              {collab.map((c) => (
                <div key={c.title} className="rounded-xl border border-line bg-surface/70 p-5">
                  <div className="mb-2 flex items-center gap-2">
                    <span className="h-2 w-2 animate-[pulse-gold_1.6s_ease-in-out_infinite] rounded-full bg-gold" />
                    <h3 className="font-semibold text-foreground" style={{ fontFamily: "var(--font-display)" }}>{c.title}</h3>
                  </div>
                  <p className="text-sm leading-relaxed text-muted">{c.body}</p>
                </div>
              ))}
            </div>
          </div>
        </section>
      </FadeIn>

      {/* Evidence band */}
      <FadeIn>
        <section className="mx-auto max-w-6xl px-6 py-16">
          <h2
            className="mb-3 text-3xl font-semibold text-foreground"
            style={{ fontFamily: "var(--font-display)" }}
          >
            Session activity, recorded for review.
          </h2>
          <p className="mb-10 max-w-2xl leading-relaxed text-muted">
            Sessions are durable events, not chat scrollback. Replay
            reasoning, tool calls, and decisions from one link.
          </p>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            {evidence.map((f) => (
              <div key={f.label} className="rounded-xl border border-line bg-surface/50 p-5">
                <f.icon size={24} className="mb-3 text-accent" />
                <div className="text-sm font-semibold text-foreground">{f.label}</div>
                <div className="mt-1 text-xs leading-relaxed text-muted">{f.desc}</div>
              </div>
            ))}
          </div>
        </section>
      </FadeIn>

      <FadeIn>
        <section className="border-t border-line bg-surface/30">
          <div className="mx-auto max-w-6xl px-6 py-16">
            <div className="flex flex-wrap items-end justify-between gap-5">
              <div>
                <span className="text-xs uppercase tracking-widest text-gold">Atlaslink 3.0</span>
                <h2 className="mt-2 text-3xl font-semibold text-foreground" style={{ fontFamily: "var(--font-display)" }}>
                  The work stays with the project.
                </h2>
              </div>
              <Link href="https://github.com/fworks-tech/atlaslink/blob/main/docs/releases/v3.0.0.md" target="_blank" rel="noopener noreferrer" className="text-sm text-accent underline underline-offset-4">
                Read the release notes
              </Link>
            </div>
            <div className="mt-8 grid gap-4 md:grid-cols-3">
              {[
                ["Room", "A live session where people can read, steer and decide with agents."],
                ["Workspace", "Files, diffs and history with clear human or session attribution."],
                ["Context", "Project memory and MCP permissions that stay visible and reviewable."],
              ].map(([title, body]) => (
                <div key={title} className="rounded-xl border border-line bg-surface/70 p-5">
                  <h3 className="font-semibold text-foreground" style={{ fontFamily: "var(--font-display)" }}>{title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-muted">{body}</p>
                </div>
              ))}
            </div>
          </div>
        </section>
      </FadeIn>

    </main>
  );
}
