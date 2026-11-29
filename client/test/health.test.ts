import { describe, expect, it } from "vitest";
import type { FeedStatus, IncidentFeed, NotifyIncident } from "../src/api";
import { health } from "../src/notifications/health";

/** The one-line answer to "is anything broken?": never "All clear" unless it's known. */

const NOW = 1_800_000_000_000;
const read = (feed: string, agoMin: number, error: string | null = null): FeedStatus => ({ feed, checkedAt: NOW - agoMin * 60_000, okAt: error ? null : NOW - agoMin * 60_000, error });
const open = (over: Partial<NotifyIncident>): NotifyIncident => ({ id: 1, severity: "warning", title: "x", ackedAt: null, ...over }) as NotifyIncident;
const feed = (over: Partial<IncidentFeed> = {}): IncidentFeed => ({ asOf: NOW, open: [], pending: [], recent: [], mutes: [], feeds: [read("endpoint", 1), read("github", 9)], ...over });

describe("health", () => {
  it("is All clear with nothing open and every feed read within its interval", () => {
    expect(health(feed(), null, NOW)).toMatchObject({ tone: "good", label: "All clear", problems: 0 });
  });

  it("counts problems, cleared ones included, coloured by the worst", () => {
    const h = health(feed({ open: [open({ id: 1 }), open({ id: 2, severity: "critical", ackedAt: NOW })] }), null, NOW);
    expect(h).toMatchObject({ tone: "bad", label: "2 problems", problems: 2, unacked: 1 });
    expect(h.quiet).toBeFalsy();
    expect(health(feed({ open: [open({ severity: "info" })] }), null, NOW)).toMatchObject({ tone: "info", label: "1 problem" });
  });

  it("stays coloured once everything is cleared, since clearing doesn't fix anything", () => {
    const h = health(feed({ open: [open({ id: 1, ackedAt: NOW }), open({ id: 2, severity: "critical", ackedAt: NOW })] }), null, NOW);
    expect(h).toMatchObject({ tone: "bad", label: "2 still broken", problems: 2, unacked: 0, quiet: true });
  });

  it("is Unknown when the incidents can't be read, and only Checking while they load", () => {
    expect(health(null, new Error("502"), NOW)).toMatchObject({ tone: "muted", label: "Unknown" });
    expect(health(null, null, NOW)).toMatchObject({ tone: "muted", label: "Checking…" });
  });

  it("isn't All clear with a feed that errored or fell behind", () => {
    expect(health(feed({ feeds: [read("endpoint", 1), read("alert", 1, "HTTP 503")] }), null, NOW)).toMatchObject({ tone: "warn", label: "Can't see Alertmanager" });
    // Two-minute feeds are late after five minutes; ten-minute ones after twenty-one.
    expect(health(feed({ feeds: [read("endpoint", 6), read("github", 9)] }), null, NOW).label).toBe("Can't see Endpoints");
    expect(health(feed({ feeds: [read("endpoint", 1), read("github", 20)] }), null, NOW).label).toBe("All clear");
    expect(health(feed({ feeds: [read("endpoint", 1), read("github", 22), read("pihole", 30)] }), null, NOW).label).toBe("Can't see 2 sources");
  });

  it("still leads with what's broken when a feed is also blind", () => {
    expect(health(feed({ open: [open({})], feeds: [read("alert", 1, "HTTP 503")] }), null, NOW).label).toBe("1 problem");
  });

  it("isn't All clear before anything has been evaluated", () => {
    expect(health(feed({ feeds: [] }), null, NOW)).toMatchObject({ tone: "muted", label: "Not checked yet" });
  });

  it("says it's watching something seen failing once, not yet confirmed", () => {
    expect(health(feed({ pending: [open({})] }), null, NOW)).toMatchObject({ tone: "warn", label: "Watching 1", problems: 0 });
  });
});
