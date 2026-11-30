import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Device, Devices, IncidentFeed, NotifyIncident } from "../src/api";
import { endpointHash } from "../src/notifications/browser";
import { IncidentFeedProvider } from "../src/notifications/feed";
import { NotificationsPage } from "../src/pages/Notifications";

/**
 * The Notifications page against a fake browser (service worker, push
 * manager, permission prompt) and a fake /api/notify.
 */

const ENDPOINT = "https://fcm.googleapis.com/push/this-phone";
const KEY = "BAEC"; // base64url of 04 01 02

interface FakeSub {
  endpoint: string;
  options: { applicationServerKey: ArrayBuffer | Uint8Array };
  toJSON(): unknown;
  unsubscribe: ReturnType<typeof vi.fn>;
}

function fakeBrowser(
  opts: { permission?: NotificationPermission; subscribed?: boolean | Uint8Array; grant?: NotificationPermission; shown?: { data: unknown; close: () => void }[]; newEndpoint?: string } = {},
) {
  const state: { sub: FakeSub | null } = { sub: null };
  const makeSub = (key: ArrayBuffer | Uint8Array, endpoint = ENDPOINT): FakeSub => ({
    endpoint,
    options: { applicationServerKey: key },
    toJSON: () => ({ endpoint, keys: { p256dh: "p", auth: "a" } }),
    unsubscribe: vi.fn(async () => {
      state.sub = null;
      return true;
    }),
  });
  // `subscribed` as bytes: subscribed with that key rather than hdctl's.
  if (opts.subscribed) state.sub = makeSub(opts.subscribed === true ? new Uint8Array([4, 1, 2]) : opts.subscribed);
  const pushManager = {
    getSubscription: vi.fn(async () => state.sub),
    subscribe: vi.fn(async (o: { applicationServerKey: Uint8Array }) => (state.sub = makeSub(o.applicationServerKey, opts.newEndpoint))),
  };
  const reg = { pushManager, getNotifications: vi.fn(async () => opts.shown ?? []) };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { register: vi.fn(async () => reg), ready: Promise.resolve(reg), getRegistration: vi.fn(async () => reg) },
  });
  const badge = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "setAppBadge", { configurable: true, value: badge });
  Object.defineProperty(navigator, "clearAppBadge", { configurable: true, value: vi.fn(async () => undefined) });
  vi.stubGlobal("PushManager", function PushManager() {});
  const notification = {
    permission: opts.permission ?? "default",
    requestPermission: vi.fn(async () => (notification.permission = opts.grant ?? "granted")),
  };
  vi.stubGlobal("Notification", notification);
  return { state, pushManager, notification, badge };
}

afterEach(() => {
  for (const k of ["serviceWorker", "setAppBadge", "clearAppBadge", "userAgent", "maxTouchPoints"]) delete (navigator as unknown as Record<string, unknown>)[k];
});

const incident = (over: Partial<NotifyIncident> = {}): NotifyIncident => ({
  id: 1, key: "target:harbor", source: "endpoint", severity: "critical", subject: "Harbor", title: "Harbor is down", body: "connection refused · 10.0.0.5:443",
  url: "/", link: "https://harbor.mfaherty.net", firstSeenAt: Date.now() - 12 * 60_000, lastSeenAt: Date.now() - 60_000, seen: 6, notifiedAt: Date.now() - 10 * 60_000,
  pushed: true, ackedAt: null, ackedBy: null, resolvedAt: null, resolution: null, mutedUntil: null, ...over,
});

let feed: IncidentFeed;
let devices: Devices | { status: number; body: unknown };
let calls: { method: string; path: string; body: unknown }[];

async function thisDevice(over: Partial<Device> = {}): Promise<Device> {
  return {
    id: 5, label: "Android · Chrome", actor: "owner@example.com", endpointHash: await endpointHash(ENDPOINT), service: "Google",
    sources: ["endpoint", "alert", "argo", "workflow"], minSeverity: "warning", recoveries: true, createdAt: Date.now() - 86_400_000,
    lastSentAt: Date.now() - 300_000, lastError: null, lastErrorAt: null, ...over,
  };
}

beforeEach(() => {
  feed = { asOf: Date.now(), open: [], pending: [], recent: [], mutes: [], feeds: [{ feed: "endpoint", checkedAt: Date.now() - 60_000, okAt: Date.now() - 60_000, error: null }] };
  devices = { publicKey: KEY, devices: [] };
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ method, path, body });
      if (path === "/api/notify/incidents") return Response.json(feed);
      if (path === "/api/notify/devices" && method === "GET") return "status" in devices ? Response.json(devices.body, { status: devices.status }) : Response.json(devices);
      if (path === "/api/notify/devices" && method === "POST") {
        const d = await thisDevice({ label: body.label });
        if (!("status" in devices)) devices.devices.push(d);
        return Response.json({ device: d, created: true, confirmation: { ok: true, status: 201 } });
      }
      return Response.json({ ok: true, open: 0 });
    }),
  );
});

/** The page, on its Incidents tab or (`"settings"`) its Settings tab. */
function renderPage(tab?: "settings") {
  return render(
    <MemoryRouter initialEntries={[tab ? `/notifications?tab=${tab}` : "/notifications"]}>
      <IncidentFeedProvider>
        <NotificationsPage />
      </IncidentFeedProvider>
    </MemoryRouter>,
  );
}

const section = (name: string) => screen.getByRole("heading", { name }).closest("section")!;

describe("turning notifications on", () => {
  it("asks permission from the tap, subscribes with hdctl's key, and registers this device by name", async () => {
    const b = fakeBrowser();
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/141.0 Mobile Safari/537.36" });
    renderPage("settings");
    fireEvent.click(await screen.findByRole("button", { name: "Turn on notifications" }));
    expect(await screen.findByText("Notifications are on. A confirmation is on its way to this device.")).toBeTruthy();

    expect(b.notification.requestPermission).toHaveBeenCalledTimes(1);
    expect(b.pushManager.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: new Uint8Array([4, 1, 2]) });
    expect(calls.find((c) => c.method === "POST")).toEqual({
      method: "POST",
      path: "/api/notify/devices",
      body: { subscription: { endpoint: ENDPOINT, keys: { p256dh: "p", auth: "a" } }, label: "Android · Chrome" },
    });
    expect(await within(section("Devices")).findByText("this device")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send a test" })).toBeTruthy();
  });

  it("says so, and registers nothing, when permission is declined", async () => {
    fakeBrowser({ grant: "denied" });
    renderPage("settings");
    fireEvent.click(await screen.findByRole("button", { name: "Turn on notifications" }));
    expect((await screen.findByRole("alert")).textContent).toContain("blocked for hdctl");
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("tells an iPhone in Safari to add hdctl to the Home Screen first", async () => {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 Version/26.1 Mobile/15E148 Safari/604.1" });
    renderPage("settings");
    expect(await screen.findByText("Add hdctl to your Home Screen")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Turn on notifications" })).toBeNull();
  });

  it("says it isn't set up until the deploy has created the VAPID keys", async () => {
    fakeBrowser();
    devices = { status: 503, body: { error: "VAPID keys aren't set.", setup: true } };
    renderPage("settings");
    expect(await screen.findByText("Not set up yet")).toBeTruthy();
  });

  it("offers to register again a subscription hdctl no longer has", async () => {
    fakeBrowser({ subscribed: true, permission: "granted" });
    renderPage("settings");
    fireEvent.click(await screen.findByRole("button", { name: "Register this device" }));
    expect(await screen.findByText("Notifications are on. A confirmation is on its way to this device.")).toBeTruthy();
  });
});

describe("this device, once on", () => {
  it("sends a test and reports the push service's answer", async () => {
    fakeBrowser({ subscribed: true, permission: "granted" });
    devices = { publicKey: KEY, devices: [await thisDevice()] };
    renderPage("settings");
    fireEvent.click(await screen.findByRole("button", { name: "Send a test" }));
    expect(await screen.findByText("Sent. It should arrive within a few seconds.")).toBeTruthy();
    expect(calls.at(-2)).toMatchObject({ method: "POST", path: "/api/notify/devices/5/test" });
  });

  it("turns off: unsubscribes the browser and removes the device", async () => {
    const b = fakeBrowser({ subscribed: true, permission: "granted" });
    devices = { publicKey: KEY, devices: [await thisDevice()] };
    renderPage("settings");
    const sub = b.state.sub!;
    fireEvent.click(await screen.findByRole("button", { name: "Turn off" }));
    expect(await screen.findByText("Turned off. hdctl won't push to this device any more.")).toBeTruthy();
    expect(screen.getByText("Notifications are off on this device.")).toBeTruthy();
    expect(sub.unsubscribe).toHaveBeenCalled();
    expect(calls).toContainEqual({ method: "DELETE", path: "/api/notify/devices/5", body: undefined });
  });

  it("changes what a device is told about", async () => {
    fakeBrowser({ subscribed: true, permission: "granted" });
    devices = { publicKey: KEY, devices: [await thisDevice()] };
    renderPage("settings");
    // Folded to a line until edited.
    expect((await screen.findByText("Outages and warnings · 4 of 8 sources · recoveries on · noise quiet")).textContent).toBeTruthy();
    expect(screen.queryByLabelText("Argo CD apps degraded or failing to sync")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit Android · Chrome" }));
    fireEvent.click(screen.getByLabelText("Argo CD apps degraded or failing to sync"));
    await vi.waitFor(() => expect(calls).toContainEqual({ method: "PATCH", path: "/api/notify/devices/5", body: { sources: ["endpoint", "alert", "workflow"] } }));
    fireEvent.change(screen.getByLabelText("Severity for Android · Chrome"), { target: { value: "critical" } });
    await vi.waitFor(() => expect(calls).toContainEqual({ method: "PATCH", path: "/api/notify/devices/5", body: { minSeverity: "critical" } }));
  });

  it("notices it subscribed with an earlier key, and resubscribes keeping its preferences", async () => {
    const b = fakeBrowser({ subscribed: new Uint8Array([4, 9, 9]), permission: "granted", newEndpoint: `${ENDPOINT}-2` });
    devices = { publicKey: KEY, devices: [await thisDevice({ minSeverity: "critical" })] };
    renderPage("settings");
    const old = b.state.sub!;
    fireEvent.click(await screen.findByRole("button", { name: "Turn on again" }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST" && c.path === "/api/notify/devices")).toBe(true));
    expect(old.unsubscribe).toHaveBeenCalled();
    expect(b.pushManager.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: new Uint8Array([4, 1, 2]) });
    expect(calls.find((c) => c.method === "POST")!.body).toMatchObject({ subscription: { endpoint: `${ENDPOINT}-2` }, replaces: ENDPOINT });
  });

  it("offers every source, the newer ones included", async () => {
    fakeBrowser({ subscribed: true, permission: "granted" });
    const all = ["endpoint", "alert", "argo", "workflow", "kuma", "proxmox", "network", "dns"] as const;
    devices = { publicKey: KEY, devices: [await thisDevice({ sources: [...all] })] };
    renderPage("settings");
    expect(await screen.findByText("Outages and warnings · every source · recoveries on · noise quiet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit Android · Chrome" }));
    for (const label of ["Uptime Kuma monitors down, certificates expiring", "Proxmox guests not running, failed backups", "UniFi devices offline, WAN or internet trouble", "Pi-hole blocking switched off"]) {
      expect(((await screen.findByLabelText(label)) as HTMLInputElement).checked, label).toBe(true);
    }
    fireEvent.click(screen.getByLabelText("Pi-hole blocking switched off"));
    await vi.waitFor(() => expect(calls).toContainEqual({ method: "PATCH", path: "/api/notify/devices/5", body: { sources: all.filter((x) => x !== "dns") } }));
  });

  it("won't uncheck a device's last source", async () => {
    fakeBrowser({ subscribed: true, permission: "granted" });
    devices = { publicKey: KEY, devices: [await thisDevice({ sources: ["alert"] })] };
    renderPage("settings");
    fireEvent.click(await screen.findByRole("button", { name: "Edit Android · Chrome" }));
    expect((screen.getByLabelText("Alertmanager alerts") as HTMLInputElement).disabled).toBe(true);
  });

  it("shows why a device went quiet", async () => {
    fakeBrowser();
    devices = { publicKey: KEY, devices: [await thisDevice({ label: "iPad · Safari", endpointHash: "other", lastError: "push service answered HTTP 403: BadJwtToken", lastErrorAt: Date.now() - 120_000 })] };
    renderPage("settings");
    expect(await screen.findByText(/push service answered HTTP 403: BadJwtToken/)).toBeTruthy();
    expect(within(section("Devices")).queryByText("this device")).toBeNull();
  });
});

describe("the record", () => {
  it("lists what's new, and clears from the page", async () => {
    fakeBrowser();
    feed.open = [incident()];
    renderPage();
    const open = await screen.findByText("Harbor is down");
    expect(open.closest("li")!.textContent).toContain("connection refused · 10.0.0.5:443");
    expect(open.getAttribute("href")).toBe("/");
    const reads = calls.filter((c) => c.path === "/api/notify/incidents").length;
    fireEvent.click(within(open.closest("li")!).getByRole("button", { name: "Clear" }));
    await vi.waitFor(() => expect(calls).toContainEqual({ method: "POST", path: "/api/notify/incidents/1/ack", body: undefined }));
    await vi.waitFor(() => expect(calls.filter((c) => c.path === "/api/notify/incidents").length).toBeGreaterThan(reads));
  });

  it("clears all that it shows at once", async () => {
    fakeBrowser();
    // Distinct first-seen times, so the order shown (newest first) doesn't hang on the clock ticking between fixtures.
    feed.open = [
      incident({ id: 2, title: "Immich is down", firstSeenAt: Date.now() - 20 * 60_000 }),
      incident({ id: 1, firstSeenAt: Date.now() - 5 * 60_000 }),
      incident({ id: 3, title: "Vault is sealed", ackedAt: Date.now() }),
    ];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Clear all (2)" }));
    await vi.waitFor(() => expect(calls).toContainEqual({ method: "POST", path: "/api/notify/incidents/ack", body: { ids: [1, 2] } }));
  });

  it("moves cleared ones out of New, to a list of what's still broken, and offers nothing to clear once all are", async () => {
    fakeBrowser();
    feed.open = [incident({ id: 1, ackedAt: Date.now(), ackedBy: "owner@example.com" }), incident({ id: 3, title: "Vault is sealed", ackedAt: Date.now() })];
    renderPage();
    const cleared = (await screen.findByRole("heading", { name: "Cleared, still broken" })).closest("section")!;
    expect(within(cleared).getByText("Harbor is down")).toBeTruthy();
    expect(cleared.textContent).toContain("cleared by owner@example.com");
    expect(within(cleared).queryByRole("button", { name: "Clear" })).toBeNull();
    expect(section("New").textContent).toContain("Nothing new");
    expect(screen.queryByRole("button", { name: /Clear all/ })).toBeNull();
  });

  it("mutes one thing for an hour", async () => {
    fakeBrowser();
    feed.open = [incident()];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Mute 1 h" }));
    await vi.waitFor(() => expect(calls).toContainEqual({ method: "POST", path: "/api/notify/incidents/1/mute", body: { minutes: 60 } }));
  });

  it("pauses everything from Settings", async () => {
    fakeBrowser();
    renderPage("settings");
    fireEvent.click(await screen.findByRole("button", { name: "Pause all notifications for 4 hours" }));
    await vi.waitFor(() => expect(calls).toContainEqual({ method: "POST", path: "/api/notify/pause", body: { minutes: 240 } }));
  });

  it("says when notifications are paused, and resumes them", async () => {
    fakeBrowser();
    feed.mutes = [{ id: 9, key: "*", label: "everything", until: Date.now() + 3600_000, actor: "owner@example.com", createdAt: Date.now() }];
    renderPage();
    expect(await screen.findByText(/Nothing is pushed until/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resume notifications" }));
    await vi.waitFor(() => expect(calls).toContainEqual({ method: "DELETE", path: "/api/notify/mutes/9", body: undefined }));
  });

  it("says which feed couldn't be read, so the record isn't taken as current", async () => {
    fakeBrowser();
    feed.feeds.push({ feed: "alert", checkedAt: Date.now() - 30_000, okAt: Date.now() - 20 * 60_000, error: "Alertmanager: HTTP 503" });
    renderPage();
    const alert = await screen.findByText(/couldn't be read: Alertmanager: HTTP 503/);
    expect(alert.closest("[role=alert]")!.textContent).toContain("Alertmanager");
  });

  it("warns when nothing has been evaluated for a while", async () => {
    fakeBrowser();
    feed.feeds = [{ feed: "endpoint", checkedAt: Date.now() - 20 * 60_000, okAt: Date.now() - 20 * 60_000, error: null }];
    renderPage();
    expect(await screen.findByText(/not evaluated for 20m: notifications may be late/)).toBeTruthy();
  });

  it("shows what it's still watching before telling anyone, and what resolved", async () => {
    fakeBrowser();
    feed.pending = [incident({ id: 2, title: "Immich is down", notifiedAt: null })];
    feed.recent = [incident({ id: 3, title: "Paperless is degraded", resolvedAt: Date.now() - 60_000, firstSeenAt: Date.now() - 13 * 60_000, resolution: "back up (HTTP 200)" })];
    renderPage();
    expect(within(await screen.findByRole("heading", { name: "Watching" }).then((h) => h.closest("section")!)).getByText("Immich is down")).toBeTruthy();
    expect(section("Resolved in the last 7 days").textContent).toContain("back up (HTTP 200) · lasted 12m");
  });
});

describe("triage", () => {
  const triage = (over: Partial<NonNullable<NotifyIncident["triage"]>> = {}): NonNullable<NotifyIncident["triage"]> => ({
    verdict: "real",
    cause: "k8node3 is at 94% memory and harbor-core was OOM-killed.",
    next: "Check what is using memory on k8node3.",
    group: "k8node3 out of memory",
    history: "First time in 7 days.",
    noise: false,
    by: "@cf/google/gemma-4-26b-a4b-it",
    at: Date.now(),
    ...over,
  });

  it("shows the likely cause, what to try, the shared cause, the history and which model said so", async () => {
    fakeBrowser();
    feed.open = [incident({ triage: triage() })];
    renderPage();
    const card = (await screen.findByText("Harbor is down")).closest("li")!;
    expect(card.textContent).toContain("Likely k8node3 is at 94% memory and harbor-core was OOM-killed.");
    expect(card.textContent).toContain("Try Check what is using memory on k8node3.");
    expect(within(card).getByText("Shared cause: k8node3 out of memory")).toBeTruthy();
    expect(card.textContent).toContain("First time in 7 days. · AI triage (gemma-4-26b-a4b-it)");
  });

  it("says when something is probably noise, and when only the model thinks so", async () => {
    fakeBrowser();
    feed.open = [
      incident({ id: 1, triage: triage({ verdict: "noise", noise: true, group: null, history: "Opened 4 times before in 7 days; 4 of 4 over within 15 min (typically 3 min)." }) }),
      incident({ id: 2, key: "k2", title: "Immich is down", triage: triage({ verdict: "noise", noise: false, group: null }) }),
    ];
    renderPage();
    await screen.findByText("Harbor is down");
    expect(within(screen.getByText("Harbor is down").closest("li")!).getByText("Probably noise")).toBeTruthy();
    expect(within(screen.getByText("Immich is down").closest("li")!).getByText("Maybe noise")).toBeTruthy();
  });

  it("says when no model answered, and shows the history alone", async () => {
    fakeBrowser();
    feed.open = [incident({ triage: triage({ verdict: null, cause: null, next: null, group: null, by: "history" }) })];
    renderPage();
    const card = (await screen.findByText("Harbor is down")).closest("li")!;
    expect(card.textContent).toContain("First time in 7 days. · no AI triage for this one");
    expect(card.textContent).not.toContain("Likely");
  });

  it("lets a device take likely noise loudly instead, and says what the AI costs today", async () => {
    fakeBrowser({ subscribed: true, permission: "granted" });
    devices = { publicKey: KEY, devices: [await thisDevice()] };
    feed.ai = { enabled: true, callsToday: 7, cap: 50 };
    renderPage("settings");
    expect((await screen.findByText(/7 of 50 Workers AI calls used today/)).textContent).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Android · Chrome" }));
    fireEvent.click(screen.getByLabelText("Likely noise arrives quietly"));
    await vi.waitFor(() => expect(calls).toContainEqual({ method: "PATCH", path: "/api/notify/devices/5", body: { quietNoise: false } }));
  });
});

describe("the page's layout", () => {
  it("opens on Incidents, with the count of what's broken on the tab, and switches to Settings", async () => {
    fakeBrowser();
    feed.open = [incident(), incident({ id: 2, title: "Immich is down", key: "target:immich" })];
    renderPage();
    const incidents = screen.getByRole("tab", { name: /Incidents/ });
    expect(incidents.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(incidents.textContent).toBe("Incidents2"));
    expect(screen.queryByRole("heading", { name: "Devices" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    expect(screen.getByRole("tab", { name: "Settings" }).getAttribute("aria-selected")).toBe("true");
    expect(await screen.findByRole("heading", { name: "This device" })).toBeTruthy();
    expect(screen.queryByText("Harbor is down")).toBeNull();
  });

  it("offers to turn this device on from the incident list too", async () => {
    fakeBrowser();
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    expect(await screen.findByText("Notifications are on. A confirmation is on its way to this device.")).toBeTruthy();
    // Once on, the prompt is gone.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Turn on" })).toBeNull());
  });

  it("shows the latest ten resolved, and the rest on request", async () => {
    fakeBrowser();
    feed.recent = Array.from({ length: 14 }, (_, n) => incident({ id: 100 + n, title: `Thing ${n} was down`, resolvedAt: Date.now() - n * 60_000, resolution: "back up" }));
    renderPage();
    await screen.findByText("Thing 0 was down");
    expect(screen.queryByText("Thing 10 was down")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all 14" }));
    expect(screen.getByText("Thing 13 was down")).toBeTruthy();
  });
});

describe("this device's lock screen", () => {
  it("closes alarms that were answered elsewhere, clears recoveries, and badges the app icon with what's left", async () => {
    const close = [vi.fn(), vi.fn(), vi.fn()];
    const b = fakeBrowser({
      shown: [
        { data: { id: 1, kind: "open" }, close: close[0]! },
        { data: { id: 2, kind: "open" }, close: close[1]! },
        { data: { id: 3, kind: "resolve" }, close: close[2]! },
      ],
    });
    feed.open = [incident({ id: 1 }), incident({ id: 4, title: "Vault is sealed", ackedAt: Date.now() })];
    renderPage();
    await screen.findByText("Harbor is down", { selector: "a" });
    await vi.waitFor(() => expect(b.badge).toHaveBeenCalledWith(1));
    expect(close.map((c) => c.mock.calls.length)).toEqual([0, 1, 1]);
  });
});
