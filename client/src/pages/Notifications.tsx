import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { post, send, type Device, type FeedStatus, type IncidentFeed, type NotifyIncident as Incident, type Mute, type NotifySeverity, type NotifySource, type PushResult } from "../api";
import { ago, time } from "../format";
import { useNow } from "../hooks";
import { AsOf, ConfirmDialog, Empty, ErrorNote, Loading, Ok, PageHeader, Pill } from "../components/ui";
import { ExternalIcon } from "../components/icons";
import { useIncidentFeed } from "../notifications/feed";
import { FEEDS, blindSpots, health, isLate } from "../notifications/health";
import { ThisDeviceCard, TurnOnPrompt, pushOutcome, useDevices, useThisDevice, type DevicesPoll } from "../notifications/device";
import { ClearAll, IncidentCard, PauseControl, clock, lasted, splitOpen, useFeedAction, type Run } from "../notifications/ui";

const SOURCES: { id: NotifySource; label: string }[] = [
  { id: "endpoint", label: "Endpoints down or degraded" },
  { id: "alert", label: "Alertmanager alerts" },
  { id: "argo", label: "Argo CD apps degraded or failing to sync" },
  { id: "workflow", label: "Failed workflow runs on main (GitHub, Gitea)" },
  { id: "kuma", label: "Uptime Kuma monitors down, certificates expiring" },
  { id: "proxmox", label: "Proxmox guests not running, failed backups" },
  { id: "network", label: "UniFi devices offline, WAN or internet trouble" },
  { id: "dns", label: "Pi-hole blocking switched off" },
];
/** Critical is what's down or unreachable: an outage. A device takes outages only unless it asks for more. */
const SEVERITY_CHOICE: { id: NotifySeverity; label: string; help: string }[] = [
  {
    id: "critical",
    label: "Outages only",
    help: "Something down or unreachable: an endpoint, a Kuma monitor, a Proxmox guest that should be running, the gateway or a switch, the WAN or internet; an invalid certificate; a critical alert. Everything else is still listed here, just not pushed.",
  },
  {
    id: "warning",
    label: "Outages and warnings",
    help: "Also degraded endpoints, Argo CD apps, failed workflows and backups, access points offline, Pi-hole not blocking, and warning alerts.",
  },
  { id: "info", label: "Everything, info included", help: "Also info alerts." },
];
const RESOLVED_SHOWN = 10;

/**
 * Two tabs: Incidents (what's wrong, and what was) and Settings (this
 * device, every device's preferences, pausing, and whether each feed is
 * being read). The tab is in the URL (?tab=settings), so it can be linked.
 */
export function NotificationsPage() {
  const feed = useIncidentFeed();
  const devices = useDevices();
  const device = useThisDevice(devices);
  const now = useNow();
  const { run, error: actionError } = useFeedAction();
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "settings" ? "settings" : "incidents";
  const data = feed.data;
  const h = health(data, feed.error, now);

  return (
    <>
      <PageHeader
        title="Notifications"
        subtitle={
          <>
            <AsOf at={feed.fetchedAt} loading={feed.loading} every={feed.intervalMs} /> · what hdctl found wrong, and what it pushes to your devices
          </>
        }
      >
        <button type="button" className="btn" onClick={() => void Promise.all([feed.reload(), devices.reload()])} disabled={feed.loading}>
          Refresh
        </button>
      </PageHeader>

      <div className="segmented" role="tablist" aria-label="Notifications">
        <button type="button" role="tab" id="tab-incidents" aria-controls="panel-incidents" aria-selected={tab === "incidents"} onClick={() => setParams({}, { replace: true })}>
          Incidents
          {h.problems > 0 && <span className={`seg-count seg-count-${h.tone}`}>{h.problems}</span>}
        </button>
        <button type="button" role="tab" id="tab-settings" aria-controls="panel-settings" aria-selected={tab === "settings"} onClick={() => setParams({ tab: "settings" }, { replace: true })}>
          Settings
        </button>
      </div>

      <ErrorNote error={actionError} />
      {tab === "incidents" ? (
        <div role="tabpanel" id="panel-incidents" aria-labelledby="tab-incidents">
          <TurnOnPrompt device={device} />
          <ErrorNote error={feed.error} />
          {!data && !feed.error && <Loading what="incidents" />}
          {data && <Incidents feed={data} now={now} run={run} />}
        </div>
      ) : (
        <div role="tabpanel" id="panel-settings" aria-labelledby="tab-settings">
          <ThisDeviceCard device={device} />
          <section className="group">
            <h2 className="group-title">Pause</h2>
            <ErrorNote error={feed.error} />
            {data ? <PauseControl paused={data.mutes.find((m) => m.key === "*") ?? null} run={run} /> : !feed.error && <Loading what="notification state" />}
          </section>
          <DeviceList devices={devices} myHash={device.hash} />
          {data && <FeedHealth feeds={data.feeds} now={now} />}
          {data?.ai && <AiUsage ai={data.ai} />}
          <How />
        </div>
      )}
    </>
  );
}

// --- Incidents ------------------------------------------------------------------------------

function Incidents({ feed, now, run }: { feed: IncidentFeed; now: number; run: Run }) {
  const paused = feed.mutes.find((m) => m.key === "*") ?? null;
  const { fresh, cleared } = splitOpen(feed.open);
  return (
    <>
      {paused && (
        <div className="note note-setup" role="status">
          <strong>Paused</strong>
          <span>
            Nothing is pushed until {clock(paused.until)} ({paused.actor}). Incidents are still recorded here.
          </span>
          <button type="button" className="btn btn-sm" onClick={() => void run(() => send("DELETE", `/api/notify/mutes/${paused.id}`))}>
            Resume notifications
          </button>
        </div>
      )}
      <FeedProblems feeds={blindSpots(feed, now)} now={now} />
      <section className="group">
        <div className="group-head">
          <h2 className="group-title">New</h2>
          <ClearAll fresh={fresh} run={run} />
        </div>
        {fresh.length === 0 ? (
          <Ok>{cleared.length ? "Nothing new. You've cleared everything below; it goes when it's fixed." : "Nothing open."}</Ok>
        ) : (
          <ul className="incident-list">
            {fresh.map((i) => (
              <IncidentCard key={i.id} incident={i} now={now} mute={feed.mutes.find((m) => m.key === i.key)} run={run} detail />
            ))}
          </ul>
        )}
      </section>
      {cleared.length > 0 && (
        <section className="group">
          <h2 className="group-title">Cleared, still broken</h2>
          <ul className="incident-list">
            {cleared.map((i) => (
              <IncidentCard key={i.id} incident={i} now={now} mute={feed.mutes.find((m) => m.key === i.key)} run={run} detail />
            ))}
          </ul>
        </section>
      )}
      <Watching pending={feed.pending} now={now} />
      <Muted mutes={feed.mutes.filter((m) => m.key !== "*")} run={run} />
      <Recent recent={feed.recent} />
    </>
  );
}

function Title({ incident: i }: { incident: Incident }) {
  return (
    <div className="incident-title">
      <Link to={i.url}>{i.title}</Link>
      {i.link && (
        <a href={i.link} target="_blank" rel="noreferrer" className="incident-ext" aria-label={`Open ${i.subject}`}>
          <ExternalIcon size={14} />
        </a>
      )}
    </div>
  );
}

/** Seen failing, not yet for long enough to tell anyone: the debounce, made visible. */
function Watching({ pending, now }: { pending: Incident[]; now: number }) {
  if (!pending.length) return null;
  return (
    <section className="group">
      <h2 className="group-title">Watching</h2>
      <ul className="list">
        {pending.map((i) => (
          <li key={i.id} className="list-item">
            <Pill tone="muted">pending</Pill>
            <div className="list-main">
              <Title incident={i} />
              <div className="muted small">
                {i.body} · failing since {clock(i.firstSeenAt)} ({lasted(i.firstSeenAt, now)}). Pushed if it&apos;s still failing at the next check.
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Muted({ mutes, run }: { mutes: Mute[]; run: Run }) {
  if (!mutes.length) return null;
  return (
    <section className="group">
      <h2 className="group-title">Muted</h2>
      <ul className="list">
        {mutes.map((m) => (
          <li key={m.id} className="list-item">
            <div className="list-main">
              <strong>{m.label}</strong>
              <div className="muted small">
                until {clock(m.until)} · by {m.actor}
              </div>
            </div>
            <div className="row-actions">
              <button type="button" className="btn btn-sm" onClick={() => void run(() => send("DELETE", `/api/notify/mutes/${m.id}`))}>
                Unmute
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Recent({ recent }: { recent: Incident[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? recent : recent.slice(0, RESOLVED_SHOWN);
  return (
    <section className="group">
      <h2 className="group-title">Resolved in the last 7 days</h2>
      {recent.length === 0 ? (
        <Empty>Nothing yet.</Empty>
      ) : (
        <>
          <ul className="list">
            {shown.map((i) => (
              <li key={i.id} className="list-item">
                <Pill tone="good">resolved</Pill>
                <div className="list-main">
                  <Title incident={i} />
                  <div className="muted small">
                    {i.resolution} · lasted {lasted(i.firstSeenAt, i.resolvedAt!)} · {time(i.resolvedAt!)}
                    {i.ackedBy && ` · cleared by ${i.ackedBy}`}
                  </div>
                </div>
              </li>
            ))}
          </ul>
          {recent.length > RESOLVED_SHOWN && (
            <button type="button" className="btn btn-sm show-more" onClick={() => setAll((a) => !a)} aria-expanded={all}>
              {all ? "Show fewer" : `Show all ${recent.length}`}
            </button>
          )}
        </>
      )}
    </section>
  );
}

/** A feed that couldn't be read, or hasn't been lately: the record may be behind for it. */
function FeedProblems({ feeds, now }: { feeds: FeedStatus[]; now: number }) {
  return (
    <>
      {feeds.map((f) => (
        <div key={f.feed} className="note note-error small feed-error" role="alert">
          <strong>{FEEDS[f.feed]!.label}</strong>
          <span>
            {f.error
              ? `couldn't be read: ${f.error}. ${f.okAt ? `Its incidents are as of its last good read, ${time(f.okAt)}.` : "It has never been read."}`
              : `not evaluated for ${lasted(f.checkedAt, now)}: notifications may be late.`}
          </span>
        </div>
      ))}
    </>
  );
}

// --- Settings --------------------------------------------------------------------------------

/** Each feed's last evaluation, all of them. */
function FeedHealth({ feeds, now }: { feeds: FeedStatus[]; now: number }) {
  const shown = feeds.filter((f) => FEEDS[f.feed]);
  if (!shown.length) return null;
  return (
    <section className="group">
      <h2 className="group-title">What hdctl reads</h2>
      <div className="feeds small">
        {shown.map((f) => (
          <span key={f.feed} className="feed" title={f.error ?? `evaluated ${time(f.checkedAt)}`}>
            <span className={`dot ${f.error ? "dot-bad" : isLate(f, now) ? "dot-warn" : "dot-good"}`} aria-hidden /> {FEEDS[f.feed]!.label}{" "}
            <span className="muted">{ago(f.checkedAt, now)}</span>
          </span>
        ))}
      </div>
      <FeedProblems feeds={shown.filter((f) => f.error || isLate(f, now))} now={now} />
    </section>
  );
}

/** "Warnings and critical · 4 of 8 sources · recoveries on · noise quiet": a device's preferences, folded. */
export function prefsSummary(d: Device): string {
  const severity = SEVERITY_CHOICE.find((c) => c.id === d.minSeverity)?.label ?? d.minSeverity;
  const sources = d.sources.length >= SOURCES.length ? "every source" : `${d.sources.length} of ${SOURCES.length} sources`;
  return `${severity} · ${sources} · recoveries ${d.recoveries ? "on" : "off"}${d.quietNoise === false ? "" : " · noise quiet"}`;
}

function DeviceList({ devices, myHash }: { devices: DevicesPoll; myHash: string | null }) {
  const now = useNow();
  const [removing, setRemoving] = useState<Device | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [note, setNote] = useState<string | null>(null);

  if (!devices.data?.devices.length) return null;
  const list = [...devices.data.devices].sort((a, b) => Number(b.endpointHash === myHash) - Number(a.endpointHash === myHash));

  async function change(d: Device, patch: Partial<Pick<Device, "sources" | "minSeverity" | "recoveries" | "quietNoise">>) {
    setError(null);
    try {
      await send("PATCH", `/api/notify/devices/${d.id}`, patch);
    } catch (err) {
      setError(err);
    }
    await devices.reload();
  }
  async function test(d: Device) {
    setError(null);
    setNote(null);
    try {
      setNote(`${d.label}: ${pushOutcome(await post<PushResult>(`/api/notify/devices/${d.id}/test`))}`);
    } catch (err) {
      setError(err);
    }
    await devices.reload();
  }

  return (
    <section className="group">
      <h2 className="group-title">Devices</h2>
      <ErrorNote error={error} />
      {note && (
        <div className="note note-ok small" role="status">
          <span>{note}</span>
        </div>
      )}
      <ul className="list devices">
        {list.map((d) => {
          const open = editing === d.id;
          return (
            <li key={d.id} className="list-item device">
              <div className="list-main">
                <div>
                  <strong>{d.label}</strong> {d.endpointHash === myHash && <Pill tone="info">this device</Pill>}
                </div>
                <div className="small">{prefsSummary(d)}</div>
                <div className="muted small">
                  {d.lastSentAt ? `last delivered ${ago(d.lastSentAt, now)}` : "nothing delivered yet"} · {d.service} push · added {time(d.createdAt)} by {d.actor}
                </div>
                {d.lastError && (
                  <div className="small tone-warn">
                    {d.lastError} ({ago(d.lastErrorAt, now)})
                  </div>
                )}
                {open && <Prefs device={d} onChange={(p) => void change(d, p)} />}
              </div>
              <div className="row-actions">
                <button type="button" className="btn btn-sm" onClick={() => setEditing(open ? null : d.id)} aria-expanded={open} aria-label={`${open ? "Done editing" : "Edit"} ${d.label}`}>
                  {open ? "Done" : "Edit"}
                </button>
                <button type="button" className="btn btn-sm" onClick={() => void test(d)}>
                  Test
                </button>
                <button type="button" className="btn btn-sm btn-danger" onClick={() => setRemoving(d)}>
                  Remove
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.label ?? "device"}?`}
        confirmLabel="Remove"
        danger
        onConfirm={async () => {
          await send("DELETE", `/api/notify/devices/${removing!.id}`);
          await devices.reload();
        }}
        onClose={() => setRemoving(null)}
      >
        <p>It stops getting notifications from hdctl. To get them again, turn them on from that device.</p>
      </ConfirmDialog>
    </section>
  );
}

function Prefs({ device, onChange }: { device: Device; onChange: (p: Partial<Pick<Device, "sources" | "minSeverity" | "recoveries" | "quietNoise">>) => void }) {
  return (
    <div className="prefs">
      <fieldset className="prefs-sources">
        <legend className="muted small">Notify about</legend>
        {SOURCES.map((s) => {
          const on = device.sources.includes(s.id);
          return (
            <label key={s.id} className="toggle">
              <input
                type="checkbox"
                checked={on}
                // At least one: a device that wants nothing should turn notifications off.
                disabled={on && device.sources.length === 1}
                onChange={() => onChange({ sources: on ? device.sources.filter((x) => x !== s.id) : [...device.sources, s.id] })}
              />
              {s.label}
            </label>
          );
        })}
      </fieldset>
      <div className="prefs-row">
        <select className="input" aria-label={`Severity for ${device.label}`} value={device.minSeverity} onChange={(e) => onChange({ minSeverity: e.target.value as NotifySeverity })}>
          {SEVERITY_CHOICE.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
        <span className="muted small prefs-help">{SEVERITY_CHOICE.find((c) => c.id === device.minSeverity)?.help}</span>
        <label className="toggle">
          <input type="checkbox" checked={device.recoveries} onChange={() => onChange({ recoveries: !device.recoveries })} />
          Tell me when it&apos;s resolved
        </label>
        <label className="toggle" title="When AI triage and the alert's own history both say it clears by itself. Never for critical.">
          <input type="checkbox" checked={device.quietNoise !== false} onChange={() => onChange({ quietNoise: device.quietNoise === false })} />
          Likely noise arrives quietly
        </label>
      </div>
    </div>
  );
}

/** What triage's model use costs today, so "cheap" can be checked rather than taken on trust. */
function AiUsage({ ai }: { ai: NonNullable<IncidentFeed["ai"]> }) {
  return (
    <section className="group">
      <h2 className="group-title">AI triage</h2>
      <p className="small">
        {ai.enabled ? (
          <>
            {ai.callsToday} of {ai.cap} Workers AI calls used today (UTC). Past the cap, new alerts get their history only, and are pushed as usual.
          </>
        ) : (
          <>Workers AI isn&apos;t bound, so new alerts get their history only.</>
        )}
      </p>
    </section>
  );
}

function How() {
  return (
    <section className="group">
      <h2 className="group-title">How it works</h2>
      <p className="muted small how">
        Every two minutes hdctl checks its own probes of every endpoint (pushed after two failed checks in a row; a whole group down, or the whole lab,
        is one notification), Alertmanager&apos;s firing alerts, Argo CD apps that are degraded or failed to sync, Uptime Kuma&apos;s monitors and
        certificates, Proxmox guests set to start at boot that aren&apos;t running, and UniFi devices, the WAN and the internet. Every ten minutes it
        checks for workflows whose latest run on the default branch failed, failed backup runs, and Pi-holes that stopped blocking. A recovery
        replaces the alarm on your lock screen, silently. <em>Clear</em> stops the alerts about a problem: no reminders, and it comes off every
        device&apos;s lock screen and badge. It stays listed as still broken (and the light stays amber or red) until it&apos;s fixed; if it recovers
        and breaks again, that&apos;s a new alert. <em>Mute 1 h</em> holds every alert about that one thing for an hour, even if it breaks again.
      </p>
      <p className="muted small how">
        <strong>AI triage.</strong> When something new opens, hdctl gathers facts from each system&apos;s own API (how often this alert fired this
        week and whether it cleared by itself, what else is wrong, Kubernetes node memory, CPU and disk, pods OOM-killed or restarting, Proxmox host
        load) and asks Workers AI for the likely cause and the first thing to check. Alerts that opened together with one likely cause arrive as one
        push. A warning arrives quietly only when the model <em>and</em> its own history both call it noise; critical never does. The model never
        opens, closes or hides anything, and when it&apos;s unavailable the alert goes out as before.
      </p>
    </section>
  );
}
