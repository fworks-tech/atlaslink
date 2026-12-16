"use client";

import Link from "next/link";
import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { track } from "@vercel/analytics";
import ThemeToggle from "@/components/ThemeToggle";
import { NotificationBell } from "@/components/NotificationBell";
import { Button, Sheet } from "@/components/ui";
import { useAuth } from "@/hooks/useAuth";
import { useNotifications } from "@/hooks/useNotifications";

interface NavLink {
  href: string;
  label: string;
  external?: boolean;
  signedInOnly?: boolean;
}

const navLinks: NavLink[] = [
  { href: "/cost", label: "Costs", signedInOnly: true },
  { href: "https://github.com/fworks-tech/atlaslink/blob/main/README.md", label: "Docs", external: true },
  { href: "https://github.com/fworks-tech/atlaslink/releases", label: "Releases", external: true },
];

const NAV_LINK = "text-sm text-muted transition-colors hover:text-foreground";

function initial(email: string): string {
  return (email.trim()[0] ?? "?").toUpperCase();
}

export default function Header() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const trackNav = useCallback((label: string) => {
    try {
      track("nav_click", { target: label.toLowerCase() });
    } catch {
      // analytics not configured — no-op
    }
  }, []);

  const router = useRouter();
  const { session, signOut } = useAuth();
  // bells poll only when signed in — anonymous visitors get no badge
  const { notifications, unreadCount, markRead } = useNotifications({ poll: session !== null });
  const links = navLinks.filter((link) => !link.signedInOnly || session !== null);

  // losing the session (sign-out in another tab) closes Account with it —
  // adjust during render, the same pattern the sidebar phone default uses
  if (!session && accountOpen) setAccountOpen(false);

  return (
    <nav className="border-b border-line">
      <div className="mx-auto flex max-w-7xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <Link
          href="/"
          className="text-xl font-semibold tracking-tight text-foreground transition-colors hover:text-foreground/80 sm:text-2xl"
          style={{ fontFamily: "var(--font-display)" }}
          onClick={() => trackNav("atlaslink")}
        >
          atlaslink<span className="text-gold">.</span>
        </Link>

        <div className="flex items-center gap-1.5 sm:gap-2">
          <div className="hidden items-center gap-5 pr-2 md:flex">
            {links.map((link) =>
              link.external ? (
                <a
                  key={link.href + link.label}
                  href={link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => trackNav(link.label)}
                  className={NAV_LINK}
                >
                  {link.label}
                </a>
              ) : (
                <Link key={link.href + link.label} href={link.href} onClick={() => trackNav(link.label)} className={NAV_LINK}>
                  {link.label}
                </Link>
              ),
            )}
          </div>

          <ThemeToggle className="hidden sm:inline-flex" />
          {session ? (
            <>
              <NotificationBell
                notifications={notifications}
                unreadCount={unreadCount}
                onMarkRead={(id) => void markRead(id)}
                onSelectSession={(sessionId) => router.push(`/atlas?session=${encodeURIComponent(sessionId)}`)}
              />
              <Button
                variant="ghost"
                size="sm"
                aria-label="Replay the tour"
                title="Replay the tour"
                onClick={() => router.push("/atlas?tour=1")}
              >
                ?
              </Button>
              <button
                type="button"
                onClick={() => setAccountOpen(true)}
                title={session.displayName || session.email}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-full border border-line bg-raised/60 pl-1 pr-2.5 text-xs text-foreground transition-colors hover:border-accent/40 sm:min-h-0 sm:py-1"
              >
                <span aria-hidden="true" className="grid h-6 w-6 place-items-center rounded-full bg-accent/15 text-[11px] font-semibold text-accent">
                  {initial(session.displayName || session.email)}
                </span>
                <span className="hidden max-w-[140px] truncate sm:inline">{session.displayName || session.email}</span>
                <span className="sr-only sm:hidden">Account</span>
              </button>
            </>
          ) : (
            <Link
              href="/login?next=/atlas"
              onClick={() => trackNav("my-atlas")}
              className="inline-flex min-h-[44px] items-center rounded-md border border-transparent bg-accent px-3 py-1.5 text-xs font-medium text-background transition-colors hover:bg-accent/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-background sm:min-h-0"
            >
              My Atlas
            </Link>
          )}

          <Button
            variant="ghost"
            size="sm"
            className="md:hidden"
            aria-label="Toggle menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
          >
            ☰
          </Button>
        </div>
      </div>

      <Sheet open={menuOpen} onClose={() => setMenuOpen(false)} title="Menu">
        <div className="space-y-1">
          {links.map((link) =>
            link.external ? (
              <a
                key={link.href + link.label}
                href={link.href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setMenuOpen(false)}
                className="block rounded-md px-3 py-2.5 text-sm text-muted transition-colors hover:bg-raised hover:text-foreground"
              >
                {link.label}
              </a>
            ) : (
              <Link
                key={link.href + link.label}
                href={link.href}
                onClick={() => setMenuOpen(false)}
                className="block rounded-md px-3 py-2.5 text-sm text-muted transition-colors hover:bg-raised hover:text-foreground"
              >
                {link.label}
              </Link>
            ),
          )}
          <div className="pt-2">
            <ThemeToggle />
          </div>
        </div>
      </Sheet>

      <Sheet
        open={accountOpen && session !== null}
        onClose={() => setAccountOpen(false)}
        title="Account"
        description={session?.email}
        footer={
          <Button
            variant="danger"
            className="w-full"
            onClick={() => {
              trackNav("signout");
              signOut();
              setAccountOpen(false);
            }}
          >
            Sign out
          </Button>
        }
      >
        <div className="space-y-3 text-sm">
          <p className="text-muted">
            You are signed in as <span className="text-foreground">{session?.email}</span>. Sessions you start are visible to
            everyone in this workspace.
          </p>
          <Link
            href="/settings"
            onClick={() => setAccountOpen(false)}
            className="block rounded-md border border-line bg-raised/60 px-3 py-2.5 text-foreground transition-colors hover:border-accent/40"
          >
            Profile &amp; settings
          </Link>
          <Link
            href="/cost"
            onClick={() => setAccountOpen(false)}
            className="block rounded-md border border-line bg-raised/60 px-3 py-2.5 text-foreground transition-colors hover:border-accent/40"
          >
            Costs &amp; usage
          </Link>
          <div className="flex items-center justify-between rounded-md border border-line bg-raised/60 px-3 py-2.5">
            <span className="text-foreground">Appearance</span>
            <ThemeToggle />
          </div>
        </div>
      </Sheet>
    </nav>
  );
}
