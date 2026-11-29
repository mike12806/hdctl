import { createContext, useContext } from "react";
import { Link } from "react-router-dom";
import { useNow } from "../hooks";
import { BellIcon, BellOffIcon, ChevronIcon } from "../components/icons";
import { ErrorNote, Loading } from "../components/ui";
import { Sheet } from "../nav";
import { TurnOnPrompt, useDevices, useThisDevice } from "./device";
import { live, useIncidentFeed } from "./feed";
import { FEEDS, blindSpots, health } from "./health";
import { ClearAll, ClearedList, IncidentCard, PauseControl, PAUSES, splitOpen, useFeedAction } from "./ui";

/** Opens the panel from anywhere in the app (the Status page's verdict). Null outside the shell. */
export const PanelOpener = createContext<(() => void) | null>(null);
export const useOpenPanel = () => useContext(PanelOpener);

/**
 * The top bar's answer to "is anything broken?", on every page: a dot and a
 * few words (All clear, 3 problems, 2 still broken, Unknown), and the bell
 * with how many are new (not cleared). A tap opens the panel with what's wrong.
 */
export function HealthButton({ onOpen, open }: { onOpen: () => void; open: boolean }) {
  const feed = useIncidentFeed();
  const now = useNow();
  const h = health(feed.data, feed.error, now);
  const paused = feed.data?.mutes.some((m) => m.key === "*") ?? false;
  const unacked = feed.data ? live(feed.data).length : 0;
  return (
    <button
      type="button"
      className={`health health-${h.tone}${h.quiet ? " health-quiet" : ""}`}
      onClick={onOpen}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={`Notifications: ${h.label}${unacked ? `, ${unacked} new` : ""}${paused ? ", paused" : ""}`}
      title={h.detail}
    >
      <span className={`dot dot-${h.tone}${h.tone === "bad" && !h.quiet ? " dot-pulse" : ""}`} aria-hidden />
      <span className="health-label">{h.label}</span>
      <span className="health-bell">
        {paused ? <BellOffIcon size={18} /> : <BellIcon size={18} />}
        {unacked > 0 && (
          <span className="tab-count" aria-hidden>
            {unacked}
          </span>
        )}
      </span>
    </button>
  );
}

/** What's wrong right now, and what to do about it, from any page. */
export function NotificationsPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Sheet open={open} onClose={onClose} title="Notifications" className="sheet-drawer">
      {open && <PanelBody onClose={onClose} />}
    </Sheet>
  );
}

function PanelBody({ onClose }: { onClose: () => void }) {
  const feed = useIncidentFeed();
  const devices = useDevices();
  const device = useThisDevice(devices);
  const { run, error } = useFeedAction();
  const now = useNow();
  const data = feed.data;
  const h = health(data, feed.error, now);
  const paused = data?.mutes.find((m) => m.key === "*") ?? null;
  const blind = data ? blindSpots(data, now) : [];
  const { fresh, cleared } = splitOpen(data?.open ?? []);

  return (
    <div className="panel">
      <div className={`verdict verdict-${h.tone}${h.quiet ? " verdict-quiet" : ""}`}>
        <span className={`dot dot-${h.tone}`} aria-hidden />
        <div>
          <strong>{h.label}</strong>
          <div className="muted small">{h.problems ? (h.unacked ? `${h.unacked} new` : "All cleared. The light goes green when they're fixed.") : h.detail}</div>
        </div>
      </div>

      <ErrorNote error={error} />
      <ErrorNote error={feed.error} />
      {!data && !feed.error && <Loading what="incidents" />}

      {blind.map((f) => (
        <div key={f.feed} className="note note-error small" role="alert">
          <strong>{FEEDS[f.feed]!.label}</strong>
          <span>{f.error ? `couldn't be read: ${f.error}` : "hasn't been evaluated lately: notifications may be late."}</span>
        </div>
      ))}

      {fresh.length > 0 && (
        <>
          <div className="panel-row">
            <h3 className="group-title">New</h3>
            <ClearAll fresh={fresh} run={run} />
          </div>
          <ul className="incident-list">
            {fresh.map((i) => (
              <IncidentCard key={i.id} incident={i} now={now} run={run} onOpen={onClose} />
            ))}
          </ul>
        </>
      )}
      <ClearedList cleared={cleared} now={now} onOpen={onClose} />
      {data && data.pending.length > 0 && (
        <p className="muted small">
          Watching {data.pending.length}: {data.pending.map((i) => i.title).join("; ")}. Pushed if still failing at the next check.
        </p>
      )}

      <TurnOnPrompt device={device} />

      {data && <PauseControl paused={paused} run={run} choices={PAUSES.slice(0, 3)} />}

      <Link to="/notifications" className="panel-link" onClick={onClose}>
        <span>History, devices and settings</span>
        <ChevronIcon size={18} />
      </Link>
    </div>
  );
}
