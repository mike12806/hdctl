import { useCallback, useState } from "react";
import { Link } from "react-router-dom";
import { post, send, type Mute, type NotifyIncident as Incident, type NotifySeverity, type NotifySource, type Triage } from "../api";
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
 * long, and what to do about it. Clear (the API's "ack") silences it: no more
 * reminders, off every lock screen and the badge; it stays listed as still
 * broken until it's fixed. `detail` adds the timeline and Mute, which the
 * Notifications page shows; the bell's panel keeps it to Clear.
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
        {i.triage && <TriageNote triage={i.triage} detail={detail} />}
        <div className="incident-meta">
          <span className={`sev-word sev-word-${i.severity}`}>{SEVERITY_WORD[i.severity]}</span> · {SOURCE_SHORT[i.source]} ·{" "}
          {detail ? (
            <>
              since {clock(i.firstSeenAt)} ({lasted(i.firstSeenAt, now)}) · still failing at {clock(i.lastSeenAt)}
            </>
          ) : (
            lasted(i.firstSeenAt, now)
          )}
          {acked && ` · cleared${detail && i.ackedBy ? ` by ${i.ackedBy}` : ""}`}
          {i.mutedUntil && ` · muted until ${clock(i.mutedUntil)}`}
          {detail && !i.pushed && " · not pushed (muted when it opened)"}
        </div>
      </div>
      <div className="incident-actions">
        {!acked && (
          <button type="button" className="btn btn-sm" onClick={() => void run(() => post(`/api/notify/incidents/${i.id}/ack`))} title="Stop the alerts about this. It stays listed until it's fixed.">
            Clear
          </button>
        )}
        {detail &&
          (mute ? (
            <button type="button" className="btn btn-sm" onClick={() => void run(() => send("DELETE", `/api/notify/mutes/${mute.id}`))}>
              Unmute
            </button>
          ) : (
            <button type="button" className="btn btn-sm" onClick={() => void run(() => post(`/api/notify/incidents/${i.id}/mute`, { minutes: 60 }))} title="Hold every alert about this for an hour, even if it breaks again.">
              Mute 1 h
            </button>
          ))}
      </div>
    </li>
  );
}

/** "@cf/google/gemma-4-26b-a4b-it" -> "gemma-4-26b-a4b-it". */
const modelName = (by: string) => by.split("/").pop() ?? by;

/**
 * What triage made of it when it opened: likely noise or a shared cause (as
 * chips), the likely cause, and what to check first. The history line is
 * computed, never the model's; on the page it says which model answered.
 */
export function TriageNote({ triage: t, detail = false }: { triage: Triage; detail?: boolean }) {
  const ai = t.by !== null && t.by !== "history";
  if (!t.cause && !t.noise && !t.group && !detail) return null;
  return (
    <div className="triage">
      {(t.noise || t.verdict === "noise" || t.group) && (
        <div className="triage-chips">
          {t.noise ? (
            <span className="triage-chip triage-noise" title="The model and this alert's own history both say it clears by itself. Devices that allow it got it quietly.">
              Probably noise
            </span>
          ) : (
            t.verdict === "noise" && (
              <span className="triage-chip" title="The model thinks so, but this alert's history doesn't back it up, so it was pushed as usual.">
                Maybe noise
              </span>
            )
          )}
          {t.group && <span className="triage-chip triage-group">Shared cause: {t.group}</span>}
        </div>
      )}
      {t.cause && (
        <div>
          <span className="triage-label">Likely</span> {t.cause}
        </div>
      )}
      {t.next && (
        <div>
          <span className="triage-label">Try</span> {t.next}
        </div>
      )}
      {detail && (
        <div className="muted small">
          {t.history}
          {ai ? ` · AI triage (${modelName(t.by!)})` : " · no AI triage for this one"}
        </div>
      )}
    </div>
  );
}

/** Open ones not yet cleared first, newest first within each. */
export const byUrgency = (a: Incident, b: Incident) => Number(a.ackedAt !== null) - Number(b.ackedAt !== null) || b.firstSeenAt - a.firstSeenAt;

/** Split the open incidents: new (not cleared yet) and cleared but still broken. */
export function splitOpen(open: Incident[]): { fresh: Incident[]; cleared: Incident[] } {
  const sorted = [...open].sort(byUrgency);
  return { fresh: sorted.filter((i) => i.ackedAt === null), cleared: sorted.filter((i) => i.ackedAt !== null) };
}

/** Clear every one on screen, by id: one raised after this render isn't cleared unseen. */
export function ClearAll({ fresh, run }: { fresh: Incident[]; run: Run }) {
  const ids = fresh.map((i) => i.id);
  if (!ids.length) return null;
  return (
    <button type="button" className="btn btn-sm btn-primary" onClick={() => void run(() => post("/api/notify/incidents/ack", { ids }))}>
      Clear all ({ids.length})
    </button>
  );
}

/** Cleared but not fixed: one line each, folded away, since nobody needs telling again. */
export function ClearedList({ cleared, now, onOpen, open = false }: { cleared: Incident[]; now: number; onOpen?: () => void; open?: boolean }) {
  if (!cleared.length) return null;
  return (
    <details className="cleared" open={open}>
      <summary>
        {cleared.length} cleared, still broken <span className="muted small">· they go when fixed</span>
      </summary>
      <ul className="cleared-list">
        {cleared.map((i) => (
          <li key={i.id} className={`sev-${i.severity}`}>
            <Link to={i.url} onClick={onOpen}>
              {i.title}
            </Link>
            <span className="muted small">
              {SOURCE_SHORT[i.source]} · {lasted(i.firstSeenAt, now)}
            </span>
          </li>
        ))}
      </ul>
    </details>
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
