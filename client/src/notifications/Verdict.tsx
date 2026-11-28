import { Link } from "react-router-dom";
import { ago } from "../format";
import { useNow } from "../hooks";
import { AlertIcon, CheckIcon } from "../components/icons";
import { useIncidentFeedIfAny } from "./feed";
import { FEEDS, health } from "./health";
import { useOpenPanel } from "./Panel";
import { SOURCE_SHORT, byUrgency, lasted } from "./ui";

/**
 * The top of the Status page: is anything broken, across everything hdctl
 * watches, in one line you can read from across the room. What's broken is
 * listed, each a link to its page; Review opens the panel to deal with it.
 */
export function Verdict() {
  const feed = useIncidentFeedIfAny();
  const openPanel = useOpenPanel();
  const now = useNow();
  if (!feed) return null;
  const h = health(feed.data, feed.error, now);
  const checked = feed.data?.feeds.filter((f) => FEEDS[f.feed]).reduce((m, f) => Math.max(m, f.checkedAt), 0) ?? 0;
  const open = feed.data ? [...feed.data.open].sort(byUrgency) : [];
  return (
    <section className={`verdict verdict-big verdict-${h.tone}${h.quiet ? " verdict-quiet" : ""}`} aria-label="Is anything broken?" aria-live="polite">
      <div className="verdict-head">
        <span className="verdict-mark" aria-hidden>
          {h.tone === "good" ? <CheckIcon size={22} /> : h.tone === "muted" ? <span className="dot dot-muted" /> : <AlertIcon size={22} />}
        </span>
        <div className="verdict-text">
          <strong>{h.label}</strong>
          <span className="muted small">
            {h.problems ? (h.unacked ? `${h.unacked} new` : "all cleared, not fixed yet") : h.detail}
            {checked > 0 && ` · checked ${ago(checked, now)}`}
          </span>
        </div>
        {openPanel && h.problems > 0 && (
          <button type="button" className="btn btn-sm" onClick={openPanel}>
            Review
          </button>
        )}
      </div>
      {open.length > 0 && (
        <ul className="verdict-list">
          {open.slice(0, 6).map((i) => (
            <li key={i.id} className={`sev-${i.severity}${i.ackedAt ? " incident-acked" : ""}`}>
              <Link to={i.url}>{i.title}</Link>
              <span className="muted small">
                {SOURCE_SHORT[i.source]} · {lasted(i.firstSeenAt, now)}
                {i.ackedAt ? " · cleared" : ""}
              </span>
            </li>
          ))}
          {open.length > 6 && (
            <li>
              <Link to="/notifications">and {open.length - 6} more</Link>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
