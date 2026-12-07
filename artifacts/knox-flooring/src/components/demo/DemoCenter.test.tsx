import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DemoCenter } from "./DemoCenter";
import type { TrainingStatus } from "./training-types";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { InstallerNavigation } from "@/components/layout/InstallerNavigation";

const mocks = vi.hoisted(() => ({ api: vi.fn(), navigate: vi.fn(), location: "/", switchPersona: vi.fn(), user: { role: "owner" as "owner" | "sales" | "operations" | "installer", actualRole: "owner" as "owner" | undefined, previewRole: null as null | "sales" } }));
vi.mock("@workspace/api-client-react", async importOriginal => ({ ...(await importOriginal<typeof import("@workspace/api-client-react")>()), customFetch: mocks.api }));
vi.mock("wouter", () => ({ useLocation: () => [mocks.location, mocks.navigate], Link: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));
vi.mock("@/contexts/auth", () => ({ useAuth: () => ({ user: mocks.user, switchPersona: mocks.switchPersona }) }));

const preferences = { userId: "owner", voiceEnabled: false, captionsEnabled: true as const, welcomeDismissed: true };
const mission = {
  key: "executive", name: "Executive Tour", role: "owner" as const, minutes: 15, summary: "Lead to payment",
  steps: [{ id: "executive-dashboard", route: "/", target: "nav-dashboard", placement: "right" as const, kind: "info" as const, title: "Your command center", explanation: "Owner priorities", instruction: "Review this control", narration: "Welcome to the command center for this flooring business and its daily priorities.", seconds: 25 }],
};

function status(kind: "info" | "action" = "info"): TrainingStatus {
  return {
    enabled: true, practice: { enabled: true, url: null }, lessons: [], manifestVersion: "test", preferences, runs: [], pageGuides: [{ key: "dashboard", name: "Dashboard", route: "/", role: ["owner"], summary: "Daily priorities", target: "nav-dashboard", narration: "Dashboard help" }],
    narration: { provider: "ElevenLabs", voice: "Adam - Engaging, Friendly and Bright", model: "eleven_multilingual_v2" },
    missions: [{ ...mission, steps: [{ ...mission.steps[0], kind }] }],
  };
}

function installApi(kind: "info" | "action" = "info") {
  mocks.api.mockImplementation((path: string, options?: RequestInit) => {
    if (path === "/api/demo/status") return Promise.resolve(status(kind));
    if (path.endsWith("/start")) return Promise.resolve({ id: "run-1", userId: "owner", missionKey: "executive", manifestVersion: "test", status: "active", currentStep: 0, voiceEnabled: JSON.parse(String(options?.body)).voiceEnabled, checkpoints: [], startedAt: "now", updatedAt: "now" });
    if (path.endsWith("/verify")) return Promise.resolve({ id: "run-1", userId: "owner", missionKey: "executive", manifestVersion: "test", status: "completed", currentStep: 0, voiceEnabled: false, checkpoints: ["executive-dashboard"], startedAt: "now", updatedAt: "now", complete: true });
    if (path === "/api/demo/preferences" && options?.method === "PUT") return Promise.resolve(preferences);
    throw new Error(`Unexpected request: ${path}`);
  });
}

function installAudio(fetchMock: ReturnType<typeof vi.fn>) {
  const play = vi.fn(() => Promise.resolve());
  const pause = vi.fn();
  const audio = vi.fn(function (this: { play: typeof play; pause: typeof pause }) { this.play = play; this.pause = pause; });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("Audio", audio);
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = vi.fn(() => "blob:training-audio");
    static revokeObjectURL = vi.fn();
  });
  return { audio, play, pause };
}

function narrationResponse(provider = "ElevenLabs", fallback = false) {
  return new Response(new Uint8Array([1, 2, 3]), { headers: {
    "Content-Type": "audio/mpeg",
    "X-Narration-Provider": provider,
    "X-Narration-Voice": provider === "ElevenLabs" ? "Selected teaching voice" : "marin",
    ...(fallback ? { "X-Narration-Fallback-Reason": "ElevenLabs is busy. Playing the backup voice; Replay tries ElevenLabs again." } : {}),
  } });
}

function mockTrainingGeometry(isVisible: (element: HTMLElement) => boolean) {
  const rect = new DOMRect(20, 80, 240, 40);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return (isVisible(this) ? [rect] : []) as unknown as DOMRectList;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return isVisible(this) ? rect : new DOMRect();
  });
  return rect;
}

describe("DemoCenter", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.location = "/"; mocks.switchPersona.mockReset(); mocks.user.role = "owner"; mocks.user.actualRole = "owner"; mocks.user.previewRole = null; });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("states the personal reset scope and sends nothing after cancellation", async () => {
    installApi(); const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<DemoCenter />); await waitFor(() => expect(mocks.api).toHaveBeenCalled());
    fireEvent(window, new Event("knox:demo-center"));
    fireEvent.click(await screen.findByRole("button", { name: "Reset my training" }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("only your mission progress and training preferences"));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Other users and all saved practice and business records will stay unchanged"));
    expect(mocks.api.mock.calls.some(([path]) => path === "/api/demo/training/reset")).toBe(false);
  });

  it("keeps failed resets visible and restores the invitation only after successful reset", async () => {
    installApi(); const original = mocks.api.getMockImplementation()!;
    let failure = true, reset = false;
    mocks.api.mockImplementation(async (path: string, options?: RequestInit) => {
      if (path === "/api/demo/training/reset") { if (failure) throw new Error("Reset was not saved. Try again."); reset = true; return { ok: true }; }
      if (path === "/api/demo/status" && reset) return { ...status(), preferences: { ...preferences, welcomeDismissed: false } };
      return original(path, options);
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<DemoCenter />); await waitFor(() => expect(mocks.api).toHaveBeenCalled());
    fireEvent(window, new Event("knox:demo-center"));
    fireEvent.click(await screen.findByRole("button", { name: "Reset my training" }));
    expect(await screen.findByText("Reset was not saved. Try again.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Not now" })).toBeNull();
    failure = false;
    fireEvent.click(screen.getByRole("button", { name: "Reset my training" }));
    expect(await screen.findByRole("button", { name: "Not now" })).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "Training Center" })).toBeNull();
  });

  it.each(["preview", "production"])("does not offer personal practice reset in %s", async kind => {
    installApi(); if (kind === "preview") mocks.user.previewRole = "sales";
    else mocks.api.mockResolvedValue({ ...status(), practice: { enabled: false, url: null } });
    render(<DemoCenter />); await waitFor(() => expect(mocks.api).toHaveBeenCalled());
    fireEvent(window, new Event("knox:demo-center"));
    await screen.findByRole("dialog", { name: "Training Center" });
    expect(screen.queryByRole("button", { name: "Reset my training" })).toBeNull();
  });

  it("exposes Installer Training in its own shell, persists invitation dismissal and loads only the scoped status endpoint", async () => {
    mocks.user.role = "installer"; mocks.user.actualRole = undefined; mocks.location = "/work-guides";
    let dismissed = false;
    const installerMission = { ...mission, key: "installer", role: "installer" as const, name: "Installer Mission" };
    mocks.api.mockImplementation(async (path: string, options?: RequestInit) => {
      if (path === "/api/demo/training/status") return { ...status(), missions: [], lessons: [installerMission], runs: [], pageGuides: [], practice: { enabled: false, url: null }, preferences: { ...preferences, welcomeDismissed: dismissed } };
      if (path === "/api/demo/preferences") { dismissed = JSON.parse(String(options?.body)).welcomeDismissed; return { ...preferences, welcomeDismissed: dismissed }; }
      throw new Error(`Unexpected installer request ${path}`);
    });
    const first = render(<InstallerNavigation />);
    fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
    await waitFor(() => expect(dismissed).toBe(true)); first.unmount();
    render(<InstallerNavigation />);
    await waitFor(() => expect(mocks.api.mock.calls.filter(([path]) => path === "/api/demo/training/status")).toHaveLength(2));
    expect(screen.queryByRole("button", { name: "Not now" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Training" }));
    expect(await screen.findByText("Training Center")).toBeVisible();
    expect(screen.getByText("Installer Mission")).toBeVisible();
    expect(mocks.api.mock.calls.some(([path]) => path === "/api/demo/status")).toBe(false);
    expect(mocks.api.mock.calls.some(([path]) => String(path).endsWith("/start"))).toBe(false);
  });

  it.each(["Escape", "Close"])("returns first-use Explore Training focus to the persistent launcher after %s", async closeAction => {
    mocks.api.mockResolvedValue({ ...status(), preferences: { ...preferences, welcomeDismissed: false } });
    mockTrainingGeometry(element => element.dataset.trainingLauncher === "true");
    render(<><button data-training-launcher="true" style={{ display: "none" }}>Hidden desktop training</button><button data-training-launcher="true">Training</button><DemoCenter /></>);
    const invitation = await screen.findByRole("button", { name: "Explore Training" });
    invitation.focus(); fireEvent.click(invitation);
    const center = await screen.findByRole("dialog", { name: "Training Center" });
    await waitFor(() => expect(invitation).not.toBeInTheDocument());
    if (closeAction === "Escape") fireEvent.keyDown(center, { key: "Escape" });
    else fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Training Center" })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Training" })).toHaveFocus());
    expect(mocks.api.mock.calls.some(([path]) => String(path).endsWith("/start"))).toBe(false);
  });

  it("preserves the exact persistent launcher for an explicitly opened Training Center", async () => {
    installApi(); mockTrainingGeometry(element => element.dataset.trainingLauncher === "true");
    render(<><button data-training-launcher="true">Other training entry</button><button data-training-launcher="true" onClick={() => window.dispatchEvent(new Event("knox:demo-center"))}>Open Training Center</button><DemoCenter /></>);
    await waitFor(() => expect(mocks.api).toHaveBeenCalled());
    const launcher = screen.getByRole("button", { name: "Open Training Center" });
    launcher.focus(); fireEvent.click(launcher);
    const center = await screen.findByRole("dialog", { name: "Training Center" });
    fireEvent.keyDown(center, { key: "Escape" });
    await waitFor(() => expect(launcher).toHaveFocus());
  });

  it("opens from the persistent Training control and completes an informational step", async () => {
    installApi();
    render(<><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /></>);
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith("/api/demo/status", expect.anything()));
    fireEvent(window, new Event("knox:demo-center"));
    expect(await screen.findByText("Training Center")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /start silently/i }));
    expect(await screen.findByText("Your command center")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /complete mission/i }));
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith(expect.stringMatching(/verify$/), expect.objectContaining({ method: "POST" })));
    expect(await screen.findByText("Training Center")).toBeInTheDocument();
  });

  it.each([
    { name: "informational walkthrough", actionIds: [], checkpoints: ["executive-dashboard"], expected: "Walkthrough finished" },
    { name: "missing saved actions", actionIds: ["practice-lead", "practice-proposal"], checkpoints: ["executive-dashboard", "unrelated-action"], expected: "Walkthrough finished · Saved practice actions still need verification" },
    { name: "one of two persisted actions", actionIds: ["practice-lead", "practice-proposal"], checkpoints: ["executive-dashboard", "practice-lead"], expected: "Walkthrough finished · 1 of 2 saved actions verified" },
    { name: "all persisted actions", actionIds: ["practice-lead", "practice-proposal"], checkpoints: ["executive-dashboard", "practice-lead", "practice-proposal"], expected: "Walkthrough finished · 2 saved actions verified" },
    { name: "single persisted action", actionIds: ["practice-lead"], checkpoints: ["practice-lead"], expected: "Walkthrough finished · 1 saved action verified" },
    { name: "skipped steps remain explicit", actionIds: ["practice-lead"], checkpoints: ["executive-dashboard:skipped", "practice-lead"], expected: "Finished with skipped steps — restart to practice" },
  ])("reports only the persisted validation scope for $name", async ({ actionIds, checkpoints, expected }) => {
    const training = status();
    training.missions[0].steps.push(...actionIds.map(id => ({ ...mission.steps[0], id, kind: "action" as const })));
    training.runs = [{ id: "completed-run", userId: "owner", missionKey: "executive", manifestVersion: "test", status: "completed", currentStep: training.missions[0].steps.length - 1, voiceEnabled: false, checkpoints, startedAt: "now", updatedAt: "now" }];
    mocks.api.mockResolvedValue(training);
    render(<DemoCenter />);
    await waitFor(() => expect(mocks.api).toHaveBeenCalled());
    fireEvent(window, new Event("knox:demo-center"));
    expect(await screen.findByText(expected)).toBeVisible();
    expect(screen.queryByText("Completed and verified")).not.toBeInTheDocument();
    expect(mocks.api.mock.calls.some(([path]) => String(path).endsWith("/verify"))).toBe(false);
  });

  it("asks the server to verify a saved practice record without supplying a client interaction result", async () => {
    installApi("action");
    render(<><button data-training-id="nav-dashboard">Save practice record</button><DemoCenter /></>);
    await waitFor(() => expect(mocks.api).toHaveBeenCalled());
    fireEvent(window, new Event("knox:demo-center"));
    fireEvent.click(await screen.findByRole("button", { name: /start silently/i }));
    fireEvent.pointerDown(await screen.findByRole("button", { name: "Save practice record" }));
    expect(await screen.findByText(/verification checks the saved practice record/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /verify & complete/i }));
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith(expect.stringMatching(/verify$/), expect.objectContaining({
      body: JSON.stringify({ runId: "run-1", stepId: "executive-dashboard", skipped: false }),
    })));
  });

  it("shows live lesson outlines and links to separate practice without starting a mission", async () => {
    const training = status();
    mocks.api.mockResolvedValue({
      ...training, practice: { enabled: false, url: "https://practice.example.test" },
      missions: [], lessons: [mission],
    });
    render(<DemoCenter />);
    await waitFor(() => expect(mocks.api).toHaveBeenCalled());
    fireEvent(window, new Event("knox:demo-center"));
    expect(await screen.findByText("Executive Tour")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /open fictional practice workspace/i })).toHaveAttribute("href", "https://practice.example.test");
    expect(screen.queryByRole("button", { name: /start silently/i })).toBeNull();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("keeps a contextual Page Guide available outside missions", async () => {
    installApi();
    render(<><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /></>);
    fireEvent.click(await screen.findByRole("button", { name: /open dashboard page guide/i }));
    expect(await screen.findByText("Dashboard Page Guide")).toBeInTheDocument();
    expect(screen.getByText("Daily priorities")).toBeInTheDocument();
  });

  it.each(["Close guide", "Exit training", "Escape"])("restores keyboard focus after %s", async (closeAction) => {
    installApi();
    render(<><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /></>);
    const trigger = await screen.findByRole("button", { name: "Open Dashboard page guide" });
    trigger.focus();
    fireEvent.click(trigger);
    const guide = await screen.findByRole("dialog", { name: "Dashboard Page Guide" });
    expect(guide).toHaveFocus();
    expect(guide).toHaveAttribute("aria-modal", "false");
    if (closeAction === "Escape") fireEvent.keyDown(guide, { key: "Escape" });
    else fireEvent.click(screen.getByRole("button", { name: closeAction }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Open Dashboard page guide" })).toHaveFocus());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("returns a reader to the original document position when closing the guide", async () => {
    installApi();
    const position = vi.spyOn(window, "scrollY", "get").mockReturnValue(240);
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    render(<><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /></>);
    fireEvent.click(await screen.findByRole("button", { name: "Open Dashboard page guide" }));
    await screen.findByRole("dialog", { name: "Dashboard Page Guide" });
    position.mockReturnValue(0);
    fireEvent.click(screen.getByRole("button", { name: "Close guide" }));
    await waitFor(() => expect(scrollTo).toHaveBeenCalledWith({ left: 0, top: 240, behavior: "instant" }));
    expect(screen.getByRole("button", { name: "Open Dashboard page guide" })).toHaveFocus();
  });

  it("uses the customer detail guide and its visible page target rather than a missing sidebar link", async () => {
    const training = status();
    training.pageGuides = [
      { key: "customers", name: "Customers", route: "/customers", role: ["owner"], target: "nav-customers", summary: "Directory help", narration: "Directory narration" },
      { key: "customer-detail", name: "Customer Record", route: "/customers/:customerId", role: ["owner"], target: "customer-overview", summary: "Review this customer's sites and history", narration: "Customer narration" },
    ];
    mocks.location = "/customers/customer-123";
    mocks.api.mockResolvedValue(training);
    const rect = { left: 80, top: 100, width: 700, height: 400 } as DOMRect;
    const originalRects = HTMLElement.prototype.getClientRects;
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
      return this.dataset.trainingId === "customer-overview" ? [rect] as unknown as DOMRectList : originalRects.call(this);
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
    render(<><main data-training-id="customer-overview">Customer sites and history</main><DemoCenter /></>);
    fireEvent.click(await screen.findByRole("button", { name: "Open Customer Record page guide" }));
    expect(await screen.findByRole("dialog", { name: "Customer Record Page Guide" })).toBeInTheDocument();
    expect(screen.getByText("Review this customer's sites and history")).toBeInTheDocument();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(document.querySelector(".ring-sky-400")).toHaveStyle({ left: "74px", top: "94px", width: "712px", height: "412px" });
  });

  it("selects a warehouse-specific guide instead of generic inventory help", async () => {
    const training = status();
    training.pageGuides = [
      { key: "inventory", name: "Inventory", route: "/inventory", role: ["owner"], target: "nav-inventory", summary: "Generic stock", narration: "Stock narration" },
      { key: "warehouse-bins", name: "Warehouse Bins", route: "/inventory/bins", role: ["owner"], target: "warehouse-bins-overview", summary: "Scan a bin and review its stored products", narration: "Bin narration" },
    ];
    mocks.location = "/inventory/bins?warehouseId=one";
    mocks.api.mockResolvedValue(training);
    render(<><main data-training-id="warehouse-bins-overview">Bins</main><DemoCenter /></>);
    fireEvent.click(await screen.findByRole("button", { name: "Open Warehouse Bins page guide" }));
    expect(await screen.findByText("Scan a bin and review its stored products")).toBeInTheDocument();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("preserves page-guide captions and lets the user retry or close when a target is unavailable", async () => {
    installApi();
    render(<DemoCenter />);
    const trigger = await screen.findByRole("button", { name: "Open Dashboard page guide" });
    vi.useFakeTimers();
    fireEvent.click(trigger);
    await act(async () => { vi.advanceTimersByTime(8001); });
    expect(screen.getByRole("dialog", { name: "Dashboard Page Guide" })).toBeInTheDocument();
    expect(screen.getByText("Daily priorities")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("The page highlight is unavailable");
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Close guide" }));
    expect(screen.getByRole("button", { name: "Open Dashboard page guide" })).toHaveFocus();
  });

  it("highlights the visible Today anchor when the first matching desktop link is hidden", async () => {
    installApi();
    mockTrainingGeometry((element) => element.tagName === "H1");
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    render(<><nav hidden><button data-training-id="nav-dashboard">Desktop Today</button></nav><h1 data-training-id="nav-dashboard">Today</h1><DemoCenter /></>);
    fireEvent.click(await screen.findByRole("button", { name: "Open Dashboard page guide" }));
    expect(document.querySelector(".ring-sky-400")).toHaveStyle({ left: "14px", top: "74px", width: "252px", height: "52px" });
    expect(scroll.mock.instances).toContain(screen.getByRole("heading", { name: "Today" }));
    expect(scroll.mock.instances).not.toContain(screen.getByText("Desktop Today"));
  });

  it("does not falsely recover a hidden DOM target when Retry is pressed", async () => {
    installApi();
    mockTrainingGeometry(() => false);
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    render(<><button hidden data-training-id="nav-dashboard">Hidden Today</button><DemoCenter /></>);
    const trigger = await screen.findByRole("button", { name: "Open Dashboard page guide" });
    vi.useFakeTimers();
    fireEvent.click(trigger);
    await act(async () => { vi.advanceTimersByTime(8001); });
    expect(screen.getByRole("status")).toHaveTextContent("The page highlight is unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(document.querySelector(".ring-sky-400")).toBeNull();
    await act(async () => { vi.advanceTimersByTime(12000); });
    expect(screen.getByRole("status")).toHaveTextContent("The page highlight is unavailable");
    expect(screen.getByText("Daily priorities")).toBeVisible();
    expect(scroll).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.getByRole("button", { name: "Open Dashboard page guide" })).toHaveFocus();
  });

  it("restarts missing-target recovery when resizing hides a previously visible control", async () => {
    installApi();
    let targetVisible = true;
    mockTrainingGeometry((element) => element.dataset.trainingId === "nav-dashboard" && targetVisible);
    render(<><button data-training-id="nav-dashboard">Today</button><DemoCenter /></>);
    const trigger = await screen.findByRole("button", { name: "Open Dashboard page guide" });
    vi.useFakeTimers();
    fireEvent.click(trigger);
    expect(document.querySelector(".ring-sky-400")).not.toBeNull();
    targetVisible = false;
    fireEvent.resize(window);
    expect(document.querySelector(".ring-sky-400")).toBeNull();
    await act(async () => { vi.advanceTimersByTime(8001); });
    expect(screen.getByRole("status")).toHaveTextContent("The page highlight is unavailable");
    targetVisible = true;
    fireEvent.resize(window);
    expect(document.querySelector(".ring-sky-400")).not.toBeNull();
    expect(screen.queryByText(/The page highlight is unavailable/)).toBeNull();
    await act(async () => { vi.advanceTimersByTime(8001); });
    expect(screen.queryByText(/The page highlight is unavailable/)).toBeNull();
  });

  it("keeps captions and explicit skip available when a mission control stays hidden", async () => {
    installApi();
    mockTrainingGeometry(() => false);
    render(<><button hidden data-training-id="nav-dashboard">Hidden Today</button><DemoCenter /></>);
    fireEvent(window, new Event("knox:demo-center"));
    const start = await screen.findByRole("button", { name: /start silently/i });
    vi.useFakeTimers();
    fireEvent.click(start);
    await act(async () => {});
    expect(screen.getByRole("dialog", { name: "Your command center" })).toBeInTheDocument();
    await act(async () => { vi.advanceTimersByTime(8001); });
    expect(screen.getByRole("dialog", { name: "This control is not available" })).toBeInTheDocument();
    expect(screen.getByText("Owner priorities")).toBeVisible();
    expect(screen.getByRole("button", { name: "Exit training" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Skip safely" }));
    await act(async () => {});
    expect(mocks.api).toHaveBeenCalledWith("/api/demo/missions/executive/verify", expect.objectContaining({
      body: JSON.stringify({ runId: "run-1", stepId: "executive-dashboard", skipped: true }),
    }));
  });

  it("closes stale contextual help after navigating to another page", async () => {
    const training = status();
    training.pageGuides.push({ key: "messages", name: "Messages", route: "/messages", role: ["owner"], target: "messages-overview", summary: "Read replies", narration: "Messages narration" });
    mocks.api.mockResolvedValue(training);
    const view = render(<DemoCenter />);
    fireEvent.click(await screen.findByRole("button", { name: "Open Dashboard page guide" }));
    expect(await screen.findByText("Daily priorities")).toBeInTheDocument();
    mocks.location = "/messages";
    view.rerender(<DemoCenter />);
    expect(await screen.findByRole("button", { name: "Open Messages page guide" })).toHaveFocus();
    expect(screen.queryByText("Daily priorities")).not.toBeInTheDocument();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("switches a password-free owner session into the sales perspective before starting sales training", async () => {
    mocks.user.actualRole = undefined;
    const salesMission = { ...mission, key: "sales", name: "Sales & Estimating Mission", role: "sales" as const };
    mocks.api.mockImplementation((path: string) => {
      if (path === "/api/demo/status") return Promise.resolve({ ...status(), missions: [salesMission] });
      if (path.endsWith("/start")) return Promise.resolve({ id: "run-sales", userId: "owner", missionKey: "sales", manifestVersion: "test", status: "active", currentStep: 0, voiceEnabled: false, checkpoints: [], startedAt: "now", updatedAt: "now" });
      throw new Error(`Unexpected request: ${path}`);
    });
    render(<><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /></>);
    fireEvent(window, new Event("knox:demo-center"));
    fireEvent.click(await screen.findByRole("button", { name: /start silently/i }));
    await waitFor(() => expect(mocks.switchPersona).toHaveBeenCalledWith("sales"));
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith("/api/demo/missions/sales/start", expect.objectContaining({ method: "POST" })));
  });

  it("retries the selected provider after backup narration without reusing a browser-cached fallback", async () => {
    installApi();
    const fetchMock = vi.fn().mockResolvedValueOnce(narrationResponse("OpenAI", true)).mockResolvedValueOnce(narrationResponse());
    const audio = installAudio(fetchMock);
    render(<><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /></>);
    await waitFor(() => expect(mocks.api).toHaveBeenCalled());
    fireEvent(window, new Event("knox:demo-center"));
    fireEvent.click(await screen.findByRole("button", { name: /start with voice/i }));
    expect(await screen.findByRole("status")).toHaveTextContent("ElevenLabs is busy. Playing the backup voice; Replay tries ElevenLabs again.");
    await waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Replay" }));
    expect(await screen.findByText(/ElevenLabs · Selected teaching voice/)).toBeInTheDocument();
    await waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/Playing the backup voice/i)).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, options] of fetchMock.mock.calls) expect(options).toMatchObject({ cache: "no-store", credentials: "include", signal: expect.any(AbortSignal) });
  });

  it("cancels pending narration when muted and ignores a late response", async () => {
    installApi();
    let resolveAudio!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveAudio = resolve; }));
    const audio = installAudio(fetchMock);
    render(<><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /></>);
    await waitFor(() => expect(mocks.api).toHaveBeenCalled());
    fireEvent(window, new Event("knox:demo-center"));
    fireEvent.click(await screen.findByRole("button", { name: /start with voice/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const request = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    fireEvent.click(await screen.findByRole("button", { name: "Mute narration" }));
    expect(request[1].signal?.aborted).toBe(true);
    await act(async () => { resolveAudio(narrationResponse("OpenAI", true)); });
    expect(audio.audio).not.toHaveBeenCalled();
    expect(screen.queryByText(/OpenAI backup narrator/)).not.toBeInTheDocument();
    expect(screen.queryByText(/temporarily unavailable/i)).not.toBeInTheDocument();
  });

  it.each(["pending", "playing"])("stops %s narration when a same-step restart returns the saved mute preference", async audioStatus => {
    const run = { id: "run-1", userId: "owner", missionKey: "executive", manifestVersion: "test", status: "active", currentStep: 0, voiceEnabled: true, checkpoints: [], startedAt: "now", updatedAt: "now" };
    mocks.api.mockImplementation(async (path: string) => {
      if (path === "/api/demo/status") return status();
      if (path.endsWith("/start")) return run;
      if (path.endsWith("/restart")) return { ...run, voiceEnabled: false };
      throw new Error(`Unexpected request: ${path}`);
    });
    let reply!: (response: Response) => void;
    const fetchMock = vi.fn((_url: string, _options: RequestInit) => audioStatus === "playing"
      ? Promise.resolve(narrationResponse())
      : new Promise<Response>(resolve => { reply = resolve; }));
    const audio = installAudio(fetchMock);
    render(<><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /></>);
    await waitFor(() => expect(mocks.api).toHaveBeenCalled());
    fireEvent(window, new Event("knox:demo-center"));
    fireEvent.click(await screen.findByRole("button", { name: "Start with Voice" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    if (audioStatus === "playing") await waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    expect(await screen.findByRole("button", { name: "Turn on narration" })).toBeVisible();
    expect(screen.getByText("Your command center")).toBeVisible();
    if (audioStatus === "playing") expect(audio.pause).toHaveBeenCalledTimes(1);
    else {
      expect(fetchMock.mock.calls[0][1].signal?.aborted).toBe(true);
      await act(async () => { reply(narrationResponse()); });
      expect(audio.play).not.toHaveBeenCalled();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("ignores narration from an old step and aborts its prefetch after advancing", async () => {
    const secondStep = { ...mission.steps[0], id: "executive-second", title: "Next lesson" };
    const training = status();
    training.missions[0].steps.push(secondStep);
    const run = { id: "run-1", userId: "owner", missionKey: "executive", manifestVersion: "test", status: "active", currentStep: 0, voiceEnabled: true, checkpoints: [], startedAt: "now", updatedAt: "now" };
    mocks.api.mockImplementation((path: string) => {
      if (path === "/api/demo/status") return Promise.resolve(training);
      if (path.endsWith("/start")) return Promise.resolve(run);
      if (path.endsWith("/verify")) return Promise.resolve({ ...run, currentStep: 1 });
      throw new Error(`Unexpected request: ${path}`);
    });
    const requests: Array<{ url: string; options: RequestInit; resolve: (response: Response) => void }> = [];
    const fetchMock = vi.fn((url: string, options: RequestInit) => new Promise<Response>((resolve) => { requests.push({ url, options, resolve }); }));
    const audio = installAudio(fetchMock);
    render(<><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /></>);
    await waitFor(() => expect(mocks.api).toHaveBeenCalled());
    fireEvent(window, new Event("knox:demo-center"));
    fireEvent.click(await screen.findByRole("button", { name: /start with voice/i }));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1].url).toContain(secondStep.id);
    expect(requests[1].options.cache).toBe("no-store");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Next lesson")).toBeInTheDocument();
    await waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[0].options.signal?.aborted).toBe(true);
    expect(requests[1].options.signal?.aborted).toBe(true);
    await act(async () => { requests[2].resolve(narrationResponse()); });
    await waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1));
    await act(async () => { requests[0].resolve(narrationResponse("OpenAI", true)); requests[1].resolve(narrationResponse()); });
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/ElevenLabs · Selected teaching voice/)).toBeInTheDocument();
    expect(screen.queryByText(/Playing the backup voice/i)).not.toBeInTheDocument();
  });
  it("offers explicit resume for an active mission from another perspective", async () => {
    const training = status();
    training.missions = [{ ...mission, key: "sales", name: "Sales mission", role: "sales" }];
    const run = { id: "other-role-run", userId: "owner", missionKey: "sales", manifestVersion: "test", status: "active" as const, currentStep: 0, voiceEnabled: false, checkpoints: [], startedAt: "now", updatedAt: "now" };
    training.runs = [run];
    mocks.switchPersona.mockImplementation(async () => { mocks.user.role = "sales"; mocks.user.previewRole = "sales"; });
    mocks.api.mockImplementation((path: string) => {
      if (path === "/api/demo/status") return Promise.resolve(training);
      if (path === "/api/demo/missions/sales") return Promise.resolve(run);
      throw new Error("Unexpected request: " + path);
    });
    render(<><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /></>);
    await screen.findByRole("button", { name: /open dashboard page guide/i });
    expect(screen.queryByText("Your command center")).not.toBeInTheDocument();
    expect(mocks.navigate).not.toHaveBeenCalled();
    fireEvent(window, new Event("knox:demo-center"));
    fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
    await waitFor(() => expect(mocks.switchPersona).toHaveBeenCalledWith("sales"));
    expect(await screen.findByText("Your command center")).toBeInTheDocument();
  });

  it("hides an active lesson immediately after switching away from its role", async () => {
    installApi();
    const view = render(<><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /></>);
    fireEvent(window, new Event("knox:demo-center"));
    fireEvent.click(await screen.findByRole("button", { name: /start silently/i }));
    expect(await screen.findByText("Your command center")).toBeInTheDocument();
    mocks.user.role = "operations";
    view.rerender(<><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /></>);
    await waitFor(() => expect(screen.queryByText("Your command center")).not.toBeInTheDocument());
  });

  it("lets business dialogs own focus and Escape while training stays paused visually", async () => {
    installApi();
    const content = (open: boolean) => <><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /><Dialog open={open}><DialogContent><DialogTitle>Record receipt</DialogTitle><DialogDescription>Save the actual delivery.</DialogDescription><input aria-label="Received boxes" /></DialogContent></Dialog></>;
    const view = render(content(false));
    fireEvent(window, new Event("knox:demo-center"));
    fireEvent.click(await screen.findByRole("button", { name: /start silently/i }));
    expect(await screen.findByText("Your command center")).toBeInTheDocument();
    view.rerender(content(true));
    await waitFor(() => expect(document.querySelector('aside[aria-labelledby="training-step-title"]')).toBeNull());
    expect(screen.getByRole("dialog", { name: "Record receipt" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByLabelText("Received boxes"), { key: "Escape" });
    expect(mocks.api.mock.calls.some(([path]) => String(path).endsWith("/exit"))).toBe(false);
    view.rerender(content(false));
    expect(await screen.findByText("Your command center")).toBeInTheDocument();
  });

  it("leaves Escape with a newly opened business dialog before its observer runs", async () => {
    installApi();
    render(<><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /></>);
    fireEvent(window, new Event("knox:demo-center"));
    fireEvent.click(await screen.findByRole("button", { name: /start silently/i }));
    expect(await screen.findByRole("dialog", { name: "Your command center" })).toBeInTheDocument();
    const businessDialog = document.createElement("div");
    businessDialog.setAttribute("role", "dialog");
    businessDialog.setAttribute("data-state", "open");
    const input = document.createElement("input");
    businessDialog.append(input);
    try {
      act(() => {
        // The first keystroke may arrive before MutationObserver updates React.
        document.body.append(businessDialog);
        fireEvent.keyDown(input, { key: "Escape" });
      });
      expect(mocks.api.mock.calls.some(([path]) => String(path).endsWith("/exit"))).toBe(false);
    } finally {
      act(() => businessDialog.remove());
    }
  });

  it("labels skipped completion without claiming verified practice", async () => {
    const training = status();
    training.runs = [{ id: "skipped-run", userId: "owner", missionKey: "executive", manifestVersion: "test", status: "completed", currentStep: 0, voiceEnabled: false, checkpoints: ["executive-dashboard:skipped"], startedAt: "now", updatedAt: "now" }];
    mocks.api.mockResolvedValue(training);
    render(<DemoCenter />);
    fireEvent(window, new Event("knox:demo-center"));
    expect(await screen.findByText("Finished with skipped steps — restart to practice")).toBeInTheDocument();
    expect(screen.queryByText("Completed and verified")).not.toBeInTheDocument();
  });

  it("shows the title at the top when advancing a scrolled training panel", async () => {
    const training = status();
    training.missions[0].steps.push({ ...mission.steps[0], id: "next-step", title: "Next step heading" });
    const run = { id: "run-1", userId: "owner", missionKey: "executive", manifestVersion: "test", status: "active", currentStep: 0, voiceEnabled: false, checkpoints: [], startedAt: "now", updatedAt: "now" };
    mocks.api.mockImplementation((path: string) => {
      if (path === "/api/demo/status") return Promise.resolve(training);
      if (path.endsWith("/start")) return Promise.resolve(run);
      if (path.endsWith("/verify")) return Promise.resolve({ ...run, currentStep: 1 });
      throw new Error("Unexpected request: " + path);
    });
    render(<><button data-training-id="nav-dashboard">Dashboard</button><DemoCenter /></>);
    fireEvent(window, new Event("knox:demo-center"));
    fireEvent.click(await screen.findByRole("button", { name: /start silently/i }));
    const panel = await screen.findByRole("dialog", { name: "Your command center" });
    panel.scrollTop = 250;
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    const nextPanel = await screen.findByRole("dialog", { name: "Next step heading" });
    await waitFor(() => expect(nextPanel.scrollTop).toBe(0));
  });

});
