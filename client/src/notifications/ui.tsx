import { useCallback, useState } from "react";
import { Link } from "react-router-dom";
import { post, send, type Mute, type NotifyIncident as Incident, type NotifySeverity, type NotifySource } from "../api";
import { ago } from "../format";
import { ExternalIcon } from "../components/icons";
import { useIncidentFeed } from "./feed";

/** What the bell's panel and the Notifications page share: how an incident reads, and acting on one. */

export const SOURCE_SHORT: Record<NotifySource, string> = {
  endpoint: "Endpoint",
  alert: "Alert",
  argo: "Argo CD",
  workflow: "Workflow",
  kuma: "Uptime Kuma",
  proxmox: "Proxmox",
  network: "Network",
  dns: "DNS",
};
const SEVERITY_WORD: Record<NotifySeverity, string> = { critical: "Critical", warning: "Warning", info: "Info" };

export const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
export const lasted = (from: number, to: number) => ago(from, to).replace(" ago", "");

export type Run = (change: () => Promise<unknown>) => Promise<void>;

/** Run a change, then re-read the feed, so what's shown is the server's answer, not a guess. */
export function useFeedAction(): { run: Run; error: unknown } {
  const feed = useIncidentFeed();
  const [error, setError] = useState<unknown>(null);
  const run = useCallback<Run>(
    async (change) => {
      setError(null);
      try {
        await change();
      } catch (err) {
        setError(err);
      }
      await feed.reload();
    },
    [feed],
  );
  return { run, error };
}

/**
 * One open incident: a stripe in its severity's colour, what's wrong, for how
 * long, and the two things to do about it. `detail` adds the timeline the
 * Notifications page shows; the bell's panel keeps it short.
 */
export function IncidentCard({ incident: i, now, mute, run, detail = false, onOpen }: { incident: Incident; now: number; mute?: Mute; run: Run; detail?: boolean; onOpen?: () => void }) {
  const acked = i.ackedAt !== null;
  return (
    <li className={`incident-card sev-${i.severity}${acked ? " incident-acked" : ""}`}>
      <div className="incident-main">
        <div className="incident-title">
          <Link to={i.url} onClick={onOpen}>
            {i.title}
          </Link>
          {i.link && (
            <a href={i.link} target="_blank" rel="noreferrer" className="incident-ext" aria-label={`Open ${i.subject}`}>
              <ExternalIcon size={14} />
            </a>
          )}
        </div>
        <div className="incident-body">{i.body}</div>
        <div className="incident-meta">
          <span className={`sev-word sev-word-${i.severity}`}>{SEVERITY_WORD[i.severity]}</span> · {SOURCE_SHORT[i.source]} ·{" "}
          {detail ? (
            <>
              since {clock(i.firstSeenAt)} ({lasted(i.firstSeenAt, now)}) · still failing at {clock(i.lastSeenAt)}
            </>
          ) : (
            lasted(i.firstSeenAt, now)
          )}
          {acked && ` · acknowledged${i.ackedBy ? ` by ${i.ackedBy}` : ""}`}
          {i.mutedUntil && ` · muted until ${clock(i.mutedUntil)}`}
          {detail && !i.pushed && " · not pushed (muted when it opened)"}
        </div>
      </div>
      <div className="incident-actions">
        {!acked && (
          <button type="button" className="btn btn-sm" onClick={() => void run(() => post(`/api/notify/incidents/${i.id}/ack`))}>
            Acknowledge
          </button>
        )}
        {mute ? (
          <button type="button" className="btn btn-sm" onClick={() => void run(() => send("DELETE", `/api/notify/mutes/${mute.id}`))}>
            Unmute
          </button>
        ) : (
          <button type="button" className="btn btn-sm" onClick={() => void run(() => post(`/api/notify/incidents/${i.id}/mute`, { minutes: 60 }))}>
            Mute 1 h
          </button>
        )}
      </div>
    </li>
  );
}

/** Open ones not yet acknowledged first, newest first within each. */
export const byUrgency = (a: Incident, b: Incident) => Number(a.ackedAt !== null) - Number(b.ackedAt !== null) || b.firstSeenAt - a.firstSeenAt;

/** Acknowledge every one on screen, by id: one raised after this render isn't acknowledged unseen. */
export function AckAll({ open, run }: { open: Incident[]; run: Run }) {
  const ids = open.filter((i) => i.ackedAt === null).map((i) => i.id);
  if (ids.length < 2) return null;
  return (
    <button type="button" className="btn btn-sm" onClick={() => void run(() => post("/api/notify/incidents/ack", { ids }))}>
      Acknowledge all ({ids.length})
    </button>
  );
}

export const PAUSES = [
  { minutes: 60, short: "1 h", label: "1 hour" },
  { minutes: 240, short: "4 h", label: "4 hours" },
  { minutes: 480, short: "8 h", label: "8 hours" },
  { minutes: 1440, short: "24 h", label: "24 hours" },
];

/** Pause every push for a while, or say until when it's paused and resume. */
export function PauseControl({ paused, run, choices = PAUSES }: { paused: Mute | null; run: Run; choices?: typeof PAUSES }) {
  if (paused)
    return (
      <div className="pause pause-on" role="status">
        <span>
          <strong>Paused</strong> until {clock(paused.until)} <span className="muted">({paused.actor})</span>
        </span>
        <button type="button" className="btn btn-sm" onClick={() => void run(() => send("DELETE", `/api/notify/mutes/${paused.id}`))}>
          Resume notifications
        </button>
      </div>
    );
  return (
    <div className="pause" role="group" aria-label="Pause all notifications">
      <span className="muted small">Pause all</span>
      {choices.map((p) => (
        <button key={p.minutes} type="button" className="chip" aria-label={`Pause all notifications for ${p.label}`} onClick={() => void run(() => post("/api/notify/pause", { minutes: p.minutes }))}>
          {p.short}
        </button>
      ))}
    </div>
  );
}
