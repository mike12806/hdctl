import type { FeedStatus, IncidentFeed, NotifySeverity } from "../api";
import type { Tone } from "../components/ui";

/**
 * Is anything broken? One answer for the whole lab, from the incidents
 * feed: what the cron found wrong in every system it reads (endpoints,
 * Alertmanager, Argo CD, Uptime Kuma, Proxmox, UniFi, Pi-hole, workflows,
 * backups), each from that system's own API.
 *
 * "All clear" is only said when it's known: every feed read recently and
 * without an error. A feed that couldn't be read, or hasn't been for a
 * while, is a blind spot, and says so rather than counting as fine.
 */

/** Each feed the cron evaluates, and how often (minutes). */
export const FEEDS: Record<string, { label: string; every: number }> = {
  endpoint: { label: "Endpoints", every: 2 },
  alert: { label: "Alertmanager", every: 2 },
  argo: { label: "Argo CD", every: 2 },
  kuma: { label: "Uptime Kuma", every: 2 },
  proxmox: { label: "Proxmox guests", every: 2 },
  unifi: { label: "UniFi", every: 2 },
  github: { label: "GitHub Actions", every: 10 },
  gitea: { label: "Gitea Actions", every: 10 },
  backup: { label: "Backups", every: 10 },
  pihole: { label: "Pi-hole", every: 10 },
};

/** Not evaluated for two of its intervals and a minute: the cron isn't keeping up, or stopped. */
export const isLate = (f: FeedStatus, now: number) => now - f.checkedAt > ((FEEDS[f.feed]?.every ?? 2) * 2 + 1) * 60_000;

/** Feeds that can't be trusted right now: unreadable, or not evaluated lately. */
export const blindSpots = (feed: IncidentFeed, now: number) => feed.feeds.filter((f) => FEEDS[f.feed] && (f.error || isLate(f, now)));

const SEVERITY_TONE: Record<NotifySeverity, Tone> = { critical: "bad", warning: "warn", info: "info" };
const RANK: Record<NotifySeverity, number> = { critical: 3, warning: 2, info: 1 };

export interface Health {
  tone: Tone;
  /** A few words: "All clear", "3 problems", "Unknown". */
  label: string;
  /** A sentence, for a title or the Status page. */
  detail: string;
  /** Open incidents, cleared or not: still broken either way. */
  problems: number;
  /** Open and not cleared: what still wants someone's attention (the bell's badge). */
  unacked: number;
  /** Broken, but every one of them cleared: shown calmer, never as fine. */
  quiet?: boolean;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function health(feed: IncidentFeed | null, error: unknown, now: number): Health {
  if (!feed)
    return error
      ? { tone: "muted", label: "Unknown", detail: "hdctl couldn't read its incidents, so it can't say whether anything is broken.", problems: 0, unacked: 0 }
      : { tone: "muted", label: "Checking…", detail: "Reading hdctl's incidents…", problems: 0, unacked: 0 };
  const open = feed.open;
  const unacked = open.filter((i) => i.ackedAt === null).length;
  const blind = blindSpots(feed, now);
  const evaluated = feed.feeds.some((f) => FEEDS[f.feed]);
  if (open.length) {
    const worst = open.reduce((w, i) => (RANK[i.severity] > RANK[w] ? i.severity : w), open[0]!.severity);
    const titles = `${open.slice(0, 3).map((i) => i.title).join("; ")}${open.length > 3 ? ` and ${open.length - 3} more` : ""}.`;
    // Clearing silences the alerts; it doesn't fix anything, so the light stays on, calmer.
    if (!unacked) return { tone: SEVERITY_TONE[worst], label: `${open.length} still broken`, detail: `Cleared, not fixed yet: ${titles}`, problems: open.length, unacked, quiet: true };
    return { tone: SEVERITY_TONE[worst], label: plural(open.length, "problem"), detail: titles, problems: open.length, unacked };
  }
  if (!evaluated) return { tone: "muted", label: "Not checked yet", detail: "hdctl hasn't evaluated anything yet.", problems: 0, unacked };
  if (blind.length)
    return {
      tone: "warn",
      label: blind.length === 1 ? `Can't see ${FEEDS[blind[0]!.feed]!.label}` : `Can't see ${blind.length} sources`,
      detail: `Nothing open, but ${blind.map((f) => FEEDS[f.feed]!.label).join(", ")} ${blind.length === 1 ? "isn't" : "aren't"} being read, so something there could be broken unseen.`,
      problems: 0,
      unacked,
    };
  if (feed.pending.length)
    return { tone: "warn", label: `Watching ${feed.pending.length}`, detail: `Nothing confirmed broken; ${plural(feed.pending.length, "thing")} failed one check and will be pushed if the next fails too.`, problems: 0, unacked };
  return { tone: "good", label: "All clear", detail: "Nothing broken in anything hdctl watches.", problems: 0, unacked };
}
