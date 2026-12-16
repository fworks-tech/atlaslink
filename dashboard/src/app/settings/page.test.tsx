import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import SettingsPage from "./page";
import { saveAuth } from "@/lib/auth";

const apiMock = vi.hoisted(() => ({
  getProfile: vi.fn(),
  getAgents: vi.fn(),
  updateProfile: vi.fn(),
}));
const authState = vi.hoisted(() => ({
  session: null as { userId: string; email: string; displayName?: string } | null,
}));
const routerMock = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));

vi.mock("@/lib/api", () => ({
  getProfile: apiMock.getProfile,
  getAgents: apiMock.getAgents,
  updateProfile: apiMock.updateProfile,
}));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ session: authState.session, signOut: vi.fn() }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => routerMock,
}));

const sessionA = { userId: "u1", email: "a@example.com", displayName: "Alice" };
const sessionB = { userId: "u2", email: "b@example.com", displayName: "Bee" };
const profileA = { user: { email: "a@example.com", display_name: "Alice A" } };
const profileB = { user: { email: "b@example.com", display_name: "Bee B" } };

beforeEach(() => {
  window.localStorage.clear();
  vi.clearAllMocks();
  apiMock.getAgents.mockResolvedValue({ agents: [], builtIn: [] });
  apiMock.updateProfile.mockResolvedValue({});
});

afterEach(cleanup);

describe("SettingsPage profile draft guard", () => {
  it("does not carry one account's draft onto another account", async () => {
    authState.session = sessionA;
    saveAuth("jwt-a", "a@example.com", "u1", "Alice");
    apiMock.getProfile.mockResolvedValueOnce(profileA).mockResolvedValue(profileB);
    const { rerender } = render(<SettingsPage />);
    const nameField = await screen.findByLabelText("Display name");
    await waitFor(() => expect(nameField).toHaveValue("Alice A"));

    fireEvent.change(nameField, { target: { value: "Draft A" } });

    // another tab signs in as B: the draft guard must reset with the user,
    // so B's loaded profile name replaces A's unsaved draft
    authState.session = sessionB;
    saveAuth("jwt-b", "b@example.com", "u2", "Bee");
    rerender(<SettingsPage />);
    await waitFor(() => expect(screen.getByLabelText("Display name")).toHaveValue("Bee B"));
    expect(screen.getByLabelText("Email")).toHaveValue("b@example.com");
  });

  it("keeps a draft typed while a save is in flight", async () => {
    authState.session = sessionA;
    saveAuth("jwt-a", "a@example.com", "u1", "Alice");
    apiMock.getProfile
      .mockResolvedValueOnce(profileA)
      .mockResolvedValue({ user: { email: "a@example.com", display_name: "Saved" } });
    let resolveSave!: (value: Record<string, never>) => void;
    apiMock.updateProfile.mockImplementation(
      () => new Promise<Record<string, never>>((resolve) => { resolveSave = resolve; })
    );
    const { rerender } = render(<SettingsPage />);
    const nameField = await screen.findByLabelText("Display name");
    await waitFor(() => expect(nameField).toHaveValue("Alice A"));
    fireEvent.change(nameField, { target: { value: "Saved" } });
    fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
    // keep typing while the save is pending
    fireEvent.change(nameField, { target: { value: "Newer draft" } });
    resolveSave({});
    // the auth snapshot refresh reloads the profile; the newer draft must win
    authState.session = { ...sessionA };
    rerender(<SettingsPage />);
    await waitFor(() => expect(apiMock.getProfile).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByLabelText("Display name")).toHaveValue("Newer draft"));
  });
});
