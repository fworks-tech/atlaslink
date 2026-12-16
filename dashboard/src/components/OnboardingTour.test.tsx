import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { OnboardingTour } from "./OnboardingTour";

const searchParamsMock = vi.fn(() => new URLSearchParams(""));
const replaceMock = vi.fn();
vi.mock("next/navigation", () => ({
  useSearchParams: () => searchParamsMock(),
  usePathname: () => "/atlas",
  useRouter: () => ({ replace: replaceMock }),
}));

function mountTargets(targets: string[]): void {
  for (const target of targets) {
    const el = document.createElement("div");
    el.setAttribute("data-tour", target);
    document.body.appendChild(el);
  }
}

beforeEach(() => {
  window.localStorage.clear();
  searchParamsMock.mockReturnValue(new URLSearchParams(""));
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("OnboardingTour", () => {
  it("opens on a first visit and walks the steps that exist on screen", async () => {
    mountTargets(["composer", "presence", "thread"]);
    render(<OnboardingTour />);
    expect(await screen.findByTestId("tour-card")).toHaveTextContent("Ask Atlas");
    expect(screen.getByText("1 / 3")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByTestId("tour-card")).toHaveTextContent("Who is in the room");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByTestId("tour-card")).toHaveTextContent("One shared thread");
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    expect(screen.queryByTestId("tour-card")).toBeNull();
    expect(window.localStorage.getItem("atlaslink:ui:tour")).toBe("done");
  });

  it("stays closed once the reader finished it", async () => {
    window.localStorage.setItem("atlaslink:ui:tour", "done");
    mountTargets(["composer"]);
    render(<OnboardingTour />);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("tour-card")).toBeNull();
  });

  it("replays on ?tour=1 and drops the param when it ends", async () => {
    window.localStorage.setItem("atlaslink:ui:tour", "done");
    searchParamsMock.mockReturnValue(new URLSearchParams("tour=1&session=ses-1"));
    mountTargets(["thread"]);
    render(<OnboardingTour />);
    expect(await screen.findByTestId("tour-card")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Skip tour" }));
    expect(replaceMock).toHaveBeenCalledWith("/atlas?session=ses-1", { scroll: false });
  });

  it("closes on Escape without pretending the reader finished", async () => {
    mountTargets(["composer"]);
    render(<OnboardingTour />);
    await screen.findByTestId("tour-card");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("tour-card")).toBeNull();
  });

  it("keeps the card inside the viewport when the anchor scrolls above it", async () => {
    mountTargets(["composer"]);
    const anchor = document.querySelector('[data-tour="composer"]') as HTMLElement;
    anchor.getBoundingClientRect = () =>
      ({ top: -200, height: 100, width: 120, left: 0, bottom: -100, right: 120, x: 0, y: -200, toJSON: () => ({}) }) as DOMRect;
    render(<OnboardingTour />);
    const card = await screen.findByTestId("tour-card");
    // the anchor rectangle lands on the next animation frame
    await waitFor(() => expect(card.style.top).toBe("16px"));
  });

  it("renders nothing when no anchor is on screen", async () => {
    render(<OnboardingTour />);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("tour-card")).toBeNull();
  });
});
