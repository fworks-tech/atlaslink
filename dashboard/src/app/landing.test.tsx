import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

const authMock = vi.fn<(session?: { jwt: string; email: string; userId: string } | null) => { session: { jwt: string; email: string; userId: string } | null; signOut: () => void }>(() => ({ session: null, signOut: () => {} }));

vi.mock("@/hooks/useAuth", () => ({ useAuth: () => authMock() }));

import LandingPage from "./page";
import DemoBanner from "@/components/DemoBanner";

afterEach(() => {
  cleanup();
  authMock.mockReturnValue({ session: null, signOut: () => {} });
});

describe("landing page", () => {
  it("renders the hero with both CTAs", () => {
    render(<LandingPage />);
    expect(screen.getByText("Ask Atlas.")).toBeDefined();
    expect(screen.getByText("Together, live.")).toBeDefined();
    const open = screen.getByRole("link", { name: "Sign in to open Atlas" });
    expect(open.getAttribute("href")).toBe("/login?next=/atlas");
    expect(screen.getByRole("link", { name: "My Atlas · sign in" }).getAttribute("href")).toBe("/login?next=/atlas");
  });

  it("renders the room band and evidence band — and none of the copied agenthood sections", () => {
    render(<LandingPage />);
    expect(screen.getByText(/The room, not the queue/i)).toBeInTheDocument();
    expect(screen.getByText(/Session activity, recorded for review/i)).toBeInTheDocument();
    expect(screen.getByText(/The work stays with the project/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Read the release notes/i })).toBeInTheDocument();
    expect(screen.queryByText(/Hand it to the room/i)).toBeNull();
    expect(screen.queryByText(/Live Shared Room/i)).toBeNull();
    expect(screen.queryByText(/specialized members/i)).toBeNull();
    expect(screen.queryByText(/Meet the team/i)).toBeNull();
    expect(screen.queryByText(/How it works/i)).toBeNull();
  });
});

describe("DemoBanner", () => {
  it("shows for anonymous visitors with a login link", () => {
    render(<DemoBanner />);
    expect(screen.getByText(/sign in to access your atlaslink workspace/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^sign in$/i }).getAttribute("href")).toBe("/login?next=/atlas");
  });

  it("hides for authenticated visitors", () => {
    authMock.mockReturnValue({ session: { jwt: "j", email: "a@b.c", userId: "u" }, signOut: () => {} });
    render(<DemoBanner />);
    expect(screen.queryByText(/sign in to access your atlaslink workspace/i)).toBeNull();
  });
});

describe("hero video", () => {
  it("autoplays the hand-it-to-the-room demo muted and on loop", () => {
    render(<LandingPage />);
    const video = screen.getByTestId("hero-video") as HTMLVideoElement;
    expect(video.getAttribute("src")).toBe("/hand-it-to-the-room.mp4");
    expect(video.autoplay).toBe(true);
    expect(video.muted).toBe(true);
    expect(video.loop).toBe(true);
    expect(video.playsInline).toBe(true);
  });
});



