import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/reload", () => ({ reloadPage: vi.fn() }));

import { reloadPage } from "../src/reload";
import { NEW_BUILD_EVENT, type IncidentFeed, type NotifyIncident, type StatusSummary } from "../src/api";
import { App } from "../src/App";
import { StatusPage } from "../src/pages/Status";
import { FakeWebSocket, monitor } from "./fakeWebSocket";

const summary = (): StatusSummary => ({
  asOf: Date.now(),
  groups: { cluster: "Cluster apps" },
  targets: [
    {
      id: "harbor", name: "Harbor", group: "cluster", link: null, endpoint: "harbor-core:80", state: "up", checkedAt: Date.now(),
      code: 200, latencyMs: 12, detail: null, since: null, changedAfter: null, uptime24h: 1, history: [],
    },
  ],
});

const kumaSnapshot = () => ({
  type: "snapshot" as const,
  asOf: Date.now(),
  monitors: [
    monitor({ id: 1, name: "dns9", type: "dns", target: "192.168.9.9:53", status: "down", msg: "SERVFAIL" }),
    monitor({ id: 2, name: "Argo", target: "https://argo.mfaherty.net", cert: { valid: true, daysRemaining: 5, validTo: null } }),
    ...Array.from({ length: 68 }, (_, i) => monitor({ id: 10 + i, name: `m${i}` })),
  ],
  incidents: [{ monitorId: 1, status: "down" as const, at: Date.now() - 60_000, msg: "SERVFAIL" }],
});

const renderStatus = () =>
  render(
    <MemoryRouter>
      <StatusPage />
    </MemoryRouter>,
  );

const fresh = () => [{ feed: "endpoint", checkedAt: Date.now() - 60_000, okAt: Date.now() - 60_000, error: null }];
const feed = (open: Partial<NotifyIncident>[] = [], over: Partial<IncidentFeed> = {}): IncidentFeed => ({
  asOf: Date.now(),
  open: open.map((o, n) => ({ title: `Problem ${n + 1}`, severity: "critical", source: "endpoint", url: "/", firstSeenAt: Date.now() - 60_000, key: `k${o.id}`, ...o })) as NotifyIncident[],
  pending: [],
  recent: [],
  mutes: [],
  feeds: fresh(),
  ...over,
});
let incidents: IncidentFeed | null = feed();

beforeEach(() => {
  vi.mocked(reloadPage).mockClear();
  incidents = feed();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === "/api/me") return Response.json({ email: "owner@example.com" });
      if (path === "/api/notify/incidents") return incidents ? Response.json(incidents) : Response.json({ error: "D1 unavailable" }, { status: 502 });
      if (path === "/api/notify/devices") return Response.json({ publicKey: "BAEC", devices: [] });
      if (path === "/api/status") return Response.json(summary());
      if (path.startsWith("/api/notify/")) return Response.json({ ok: true, open: 0 });
      // Other pages, which these tests only navigate through.
      return Response.json({ error: "not in this test" }, { status: 503 });
    }),
  );
});

async function renderApp(at = "/") {
  render(
    <MemoryRouter initialEntries={[at]}>
      <App />
    </MemoryRouter>,
  );
  await screen.findByText("owner@example.com");
}

/** The top bar's pill: "Notifications: 3 problems, 2 new". */
const pill = () => screen.getByRole("button", { name: /^Notifications:/ });
const bottomBar = () => document.querySelector<HTMLElement>(".bottombar")!;

const pageshow = (persisted: boolean) => Object.assign(new Event("pageshow"), { persisted });

describe("App", () => {
  it("reloads onto a new deploy as soon as the Worker reports one", async () => {
    await renderApp();
    act(() => void window.dispatchEvent(new CustomEvent(NEW_BUILD_EVENT, { detail: "newer" })));
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it("asks first while a confirmation dialog is open, so nothing typed is lost", async () => {
    await renderApp();
    const dialog = document.body.appendChild(document.createElement("dialog"));
    dialog.setAttribute("open", "");
    act(() => void window.dispatchEvent(new CustomEvent(NEW_BUILD_EVENT, { detail: "newer" })));
    expect(reloadPage).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("hdctl was updated");
    act(() => screen.getByRole("button", { name: "Reload" }).click());
    expect(reloadPage).toHaveBeenCalledTimes(1);
    dialog.remove();
  });

  it("doesn't hold a reload back for an open navigation sheet, which holds nothing typed", async () => {
    await renderApp();
    fireEvent.click(within(bottomBar()).getByRole("button", { name: "More" }));
    expect(document.querySelector("dialog.sheet[open]")).not.toBeNull();
    act(() => void window.dispatchEvent(new CustomEvent(NEW_BUILD_EVENT, { detail: "newer" })));
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it("reloads a page restored from the back/forward cache, and only that", async () => {
    await renderApp();
    act(() => void window.dispatchEvent(pageshow(false)));
    expect(reloadPage).not.toHaveBeenCalled();
    act(() => void window.dispatchEvent(pageshow(true)));
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });
});

describe("Is anything broken, on every page", () => {
  it("says All clear only when every feed was read lately and nothing is open", async () => {
    await renderApp("/proxmox");
    await waitFor(() => expect(pill().getAttribute("aria-label")).toBe("Notifications: All clear"));
    expect(pill().className).toContain("health-good");
    expect(pill().querySelector(".tab-count")).toBeNull();
  });

  it("counts what's broken, cleared or not, and badges what's new", async () => {
    incidents = feed([
      { id: 1, ackedAt: null, severity: "warning" },
      { id: 2, ackedAt: 1, severity: "critical" },
      { id: 3, ackedAt: null, severity: "warning" },
    ]);
    await renderApp("/argo");
    await waitFor(() => expect(pill().getAttribute("aria-label")).toBe("Notifications: 3 problems, 2 new"));
    // The worst one sets the colour, cleared or not: it's still broken.
    expect(pill().className).toContain("health-bad");
    expect(pill().querySelector(".tab-count")!.textContent).toBe("2");
    expect(document.title).toBe("(3) hdctl");
  });

  it("stays honest once everything's cleared: still broken, calmer, no badge", async () => {
    incidents = feed([
      { id: 1, ackedAt: 1, severity: "critical" },
      { id: 2, ackedAt: 1, severity: "warning" },
    ]);
    await renderApp();
    await waitFor(() => expect(pill().getAttribute("aria-label")).toBe("Notifications: 2 still broken"));
    expect(pill().className).toContain("health-bad");
    expect(pill().className).toContain("health-quiet");
    expect(pill().querySelector(".tab-count")).toBeNull();
  });

  it("says Unknown, never All clear, when it can't read the incidents", async () => {
    incidents = null;
    await renderApp();
    await waitFor(() => expect(pill().getAttribute("aria-label")).toBe("Notifications: Unknown"));
    expect(pill().className).toContain("health-muted");
  });

  it("names a feed it can't read rather than calling it fine", async () => {
    incidents = feed([], { feeds: [...fresh(), { feed: "alert", checkedAt: Date.now() - 30_000, okAt: null, error: "Alertmanager: HTTP 503" }] });
    await renderApp();
    await waitFor(() => expect(pill().getAttribute("aria-label")).toBe("Notifications: Can't see Alertmanager"));
  });

  it("opens the panel with what's broken, acts there, and gets out of the way when you go to one", async () => {
    incidents = feed([{ id: 7, title: "Harbor is down", url: "/proxmox", ackedAt: null }]);
    await renderApp("/argo");
    await waitFor(() => expect(pill().getAttribute("aria-label")).toContain("1 problem"));
    fireEvent.click(pill());
    const panel = screen.getByRole("dialog", { name: "Notifications" });
    expect(panel.hasAttribute("open")).toBe(true);
    expect(within(panel).getByText("History, devices and settings").closest("a")!.getAttribute("href")).toBe("/notifications");

    // One button per alert, and no Mute here: the panel is for clearing.
    expect(within(panel).queryByRole("button", { name: "Mute 1 h" })).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([p, init]) => p === "/api/notify/incidents/7/ack" && init?.method === "POST")).toBe(true));

    fireEvent.click(within(panel).getByRole("link", { name: "Harbor is down" }));
    await waitFor(() => expect(panel.hasAttribute("open")).toBe(false));
    expect(document.querySelector(".tab-active")!.textContent).toBe("Proxmox");
  });
});

describe("Status page verdict", () => {
  it("leads with the answer and lists what's broken, each a link to its page", async () => {
    incidents = feed([
      { id: 1, title: "Harbor is down", url: "/", ackedAt: null },
      { id: 2, title: "immich is degraded in Argo CD", url: "/argo", source: "argo", severity: "warning", ackedAt: 1 },
    ]);
    await renderApp();
    const verdict = await screen.findByRole("region", { name: "Is anything broken?" });
    await waitFor(() => expect(verdict.textContent).toContain("2 problems"));
    expect(verdict.textContent).toContain("1 new");
    expect(within(verdict).getByRole("link", { name: "immich is degraded in Argo CD" }).getAttribute("href")).toBe("/argo");
    fireEvent.click(within(verdict).getByRole("button", { name: "Review" }));
    expect(screen.getByRole("dialog", { name: "Notifications" }).hasAttribute("open")).toBe(true);
  });

  it("says All clear when it is", async () => {
    await renderApp();
    const verdict = await screen.findByRole("region", { name: "Is anything broken?" });
    await waitFor(() => expect(verdict.textContent).toContain("All clear"));
    expect(verdict.textContent).toContain("Nothing broken in anything hdctl watches");
  });
});

describe("Getting around on a phone", () => {
  it("has Status, three pinned pages and More in the bottom bar", async () => {
    await renderApp();
    expect([...bottomBar().querySelectorAll(".bottom-item")].map((e) => e.textContent)).toEqual(["Status", "Argo CD", "Proxmox", "PRs", "More"]);
    expect(within(bottomBar()).getByRole("link", { name: "Status" }).className).toContain("bottom-active");
  });

  it("lights More on a page that isn't in the bar, and More lists every page", async () => {
    await renderApp("/dns");
    const more = within(bottomBar()).getByRole("button", { name: "More" });
    expect(more.className).toContain("bottom-active");
    fireEvent.click(more);
    const sheet = screen.getByRole("dialog", { name: "All pages" });
    const tiles = within(sheet).getAllByRole("link");
    expect(tiles.map((t) => t.textContent)).toEqual(["Status", "Metrics", "Argo CD", "Proxmox", "UniFi", "DNS", "Uptime", "Actions", "Pull requests", "Notifications", "Audit"]);
    expect(within(sheet).getByRole("link", { name: "DNS" }).className).toContain("page-tile-active");
    fireEvent.click(within(sheet).getByRole("link", { name: "Audit" }));
    await waitFor(() => expect(sheet.hasAttribute("open")).toBe(false));
    expect(document.querySelector(".tab-active")!.textContent).toBe("Audit");
  });

  it("lets you choose the bar's three, keeps the choice on this device, and holds Status in place", async () => {
    await renderApp();
    fireEvent.click(within(bottomBar()).getByRole("button", { name: "More" }));
    const sheet = screen.getByRole("dialog", { name: "All pages" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Edit tab bar" }));
    expect((within(sheet).getByRole("button", { name: "Unpin Status" }) as HTMLButtonElement).disabled).toBe(true);
    // Full: a fourth can't be added until one comes off.
    expect((within(sheet).getByRole("button", { name: "Pin UniFi" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(sheet).getByRole("button", { name: "Unpin Proxmox" }));
    fireEvent.click(within(sheet).getByRole("button", { name: "Pin UniFi" }));
    expect([...bottomBar().querySelectorAll(".bottom-item")].map((e) => e.textContent)).toEqual(["Status", "Argo CD", "PRs", "UniFi", "More"]);
    expect(JSON.parse(localStorage.getItem("hdctl:tabbar")!)).toEqual(["/argo", "/pulls", "/unifi"]);

    fireEvent.click(within(sheet).getByRole("button", { name: "Reset" }));
    expect([...bottomBar().querySelectorAll(".bottom-item")].map((e) => e.textContent)).toEqual(["Status", "Argo CD", "Proxmox", "PRs", "More"]);
  });

  it("ignores a saved choice it doesn't recognise", async () => {
    localStorage.setItem("hdctl:tabbar", JSON.stringify(["/", "/nope", 4, "/audit"]));
    await renderApp();
    expect([...bottomBar().querySelectorAll(".bottom-item")].map((e) => e.textContent)).toEqual(["Status", "Audit", "More"]);
  });
});

describe("Status page", () => {
  it("takes the board down when a refresh fails, rather than showing the last one", async () => {
    vi.useFakeTimers();
    let tunnelDown = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => (tunnelDown ? Response.json({ error: "tunnel down" }, { status: 502 }) : Response.json(summary()))),
    );
    renderStatus();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("Harbor")).toBeTruthy();
    expect(screen.getByText(/live · as of/)).toBeTruthy();

    tunnelDown = true;
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.queryByText("Harbor")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("tunnel down");
    expect(screen.getByText(/^no data/)).toBeTruthy();
  });

  it("leads with Uptime Kuma, live: counts, what's down, certificates expiring soon and today's changes", async () => {
    renderStatus();
    const kumaSection = await screen.findByRole("region", { name: "Uptime Kuma" });
    expect(kumaSection.textContent).toContain("Connecting to Uptime Kuma");
    expect(FakeWebSocket.latest().url).toBe(`ws://${location.host}/api/kuma/live`);
    FakeWebSocket.latest().push(kumaSnapshot());
    expect(kumaSection.textContent).toContain("69Up");
    expect(kumaSection.textContent).toContain("1Down");
    expect(within(kumaSection).getAllByText("SERVFAIL").length).toBeGreaterThan(0);
    expect(within(kumaSection).getByText("cert 5 days")).toBeTruthy();
    expect(within(kumaSection).getByText("Changes in the last 24 hours")).toBeTruthy();
    expect(within(kumaSection).getByText(/live · pushed by Uptime Kuma/)).toBeTruthy();
    expect(within(kumaSection).getByRole("link", { name: "All monitors" }).getAttribute("href")).toBe("/uptime");
    expect(await screen.findByText("Harbor")).toBeTruthy();

    // dns9 recovers: pushed, not polled.
    FakeWebSocket.latest().push({ type: "update", asOf: Date.now(), monitors: [monitor({ id: 1, name: "dns9", status: "up" })], removed: [], incidents: [] });
    expect(kumaSection.textContent).toContain("70Up");
    expect(kumaSection.textContent).toContain("0Down");
  });

  it("keeps the endpoint board when Kuma fails, and shows Kuma's error, with no monitors, only in its own section", async () => {
    renderStatus();
    const kumaSection = await screen.findByRole("region", { name: "Uptime Kuma" });
    FakeWebSocket.latest().push(kumaSnapshot());
    FakeWebSocket.latest().push({ type: "error", error: "Uptime Kuma closed the connection." });
    expect(within(kumaSection).getByRole("alert").textContent).toContain("closed the connection");
    expect(within(kumaSection).queryByText("dns9")).toBeNull();
    expect(kumaSection.textContent).not.toContain("69Up");
    expect(await screen.findByText("Harbor")).toBeTruthy();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("says that it refreshes itself, and how often", async () => {
    renderStatus();
    expect((await screen.findByText(/live · as of/)).textContent).toContain("auto-refresh every 30 s");
  });
});
