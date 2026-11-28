import { useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { NavLink, useLocation } from "react-router-dom";
import {
  ArgoIcon,
  BellIcon,
  CheckIcon,
  CloseIcon,
  GlobeIcon,
  GridIcon,
  HeartIcon,
  ListIcon,
  MetricsIcon,
  PinIcon,
  PlayIcon,
  PullIcon,
  ServerIcon,
  StatusIcon,
  WifiIcon,
} from "./components/icons";

/**
 * Getting around. Every page, in one list; on a wide screen they're all tabs
 * in the top bar. On a phone the bottom bar has room for five, in thumb
 * reach: Status, three pages of your choosing, and More, a sheet with every
 * page. Which three is a per-device preference (localStorage), editable from
 * the sheet; notifications don't need a slot, since the bell in the top bar
 * is on every page.
 */

export interface Page {
  to: string;
  label: string;
  /** Shorter, for the bottom bar where space is tight. */
  short?: string;
  icon: ComponentType<{ size?: number }>;
  end?: boolean;
}

export const PAGES: Page[] = [
  { to: "/", label: "Status", icon: StatusIcon, end: true },
  { to: "/metrics", label: "Metrics", icon: MetricsIcon },
  { to: "/argo", label: "Argo CD", icon: ArgoIcon },
  { to: "/proxmox", label: "Proxmox", icon: ServerIcon },
  { to: "/unifi", label: "UniFi", icon: WifiIcon },
  { to: "/dns", label: "DNS", icon: GlobeIcon },
  { to: "/uptime", label: "Uptime", icon: HeartIcon },
  { to: "/actions", label: "Actions", icon: PlayIcon },
  { to: "/pulls", label: "Pull requests", short: "PRs", icon: PullIcon },
  { to: "/notifications", label: "Notifications", short: "Alerts", icon: BellIcon },
  { to: "/audit", label: "Audit", icon: ListIcon },
];

export const PIN_SLOTS = 3;
export const DEFAULT_PINS = ["/argo", "/proxmox", "/pulls"];
const PIN_KEY = "hdctl:tabbar";
const pinnable = (to: string) => to !== "/" && PAGES.some((p) => p.to === to);

function readPins(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(PIN_KEY) ?? "null") as unknown;
    if (Array.isArray(saved)) {
      const valid = saved.filter((x): x is string => typeof x === "string" && pinnable(x)).slice(0, PIN_SLOTS);
      if (valid.length) return valid;
    }
  } catch {
    // storage unavailable: the defaults
  }
  return DEFAULT_PINS;
}

/** This device's chosen tab bar pages. */
export function usePins() {
  const [pins, setPins] = useState<string[]>(readPins);
  const save = useCallback((next: string[]) => {
    setPins(next);
    try {
      localStorage.setItem(PIN_KEY, JSON.stringify(next));
    } catch {
      // kept for this visit only
    }
  }, []);
  const toggle = useCallback(
    (to: string) => {
      if (!pinnable(to)) return;
      if (pins.includes(to)) save(pins.filter((p) => p !== to));
      else if (pins.length < PIN_SLOTS) save([...pins, to]);
    },
    [pins, save],
  );
  return { pins, toggle, reset: () => save(DEFAULT_PINS) };
}

/** Whether a path is the given page (Status only for "/", others including sub-paths). */
export const isAt = (pathname: string, p: Page) => (p.end ? pathname === p.to : pathname === p.to || pathname.startsWith(`${p.to}/`));

/**
 * The top bar's tabs on a wider screen: every page but Notifications (the
 * health button beside them is its way in), icon and label; just the icon,
 * but for the current page, when the window is narrower.
 */
export function TopTabs() {
  return (
    <nav className="tabs" aria-label="Pages">
      {PAGES.filter((p) => p.to !== "/notifications").map((p) => (
        <NavLink key={p.to} to={p.to} end={p.end} title={p.label} className={({ isActive }) => `tab${isActive ? " tab-active" : ""}`}>
          <p.icon size={18} />
          <span className="tab-label">{p.label}</span>
        </NavLink>
      ))}
    </nav>
  );
}

/** The phone's bottom bar: Status, the pinned pages, More. */
export function BottomBar({ pins, onMore, moreOpen }: { pins: string[]; onMore: () => void; moreOpen: boolean }) {
  const { pathname } = useLocation();
  const shown = [PAGES[0]!, ...pins.map((to) => PAGES.find((p) => p.to === to)!).filter(Boolean)];
  const elsewhere = !shown.some((p) => isAt(pathname, p));
  return (
    <nav className="bottombar" aria-label="Pages">
      {shown.map((p) => (
        <NavLink key={p.to} to={p.to} end={p.end} className={({ isActive }) => `bottom-item${isActive ? " bottom-active" : ""}`}>
          <p.icon size={22} />
          <span>{p.short ?? p.label}</span>
        </NavLink>
      ))}
      <button type="button" className={`bottom-item${elsewhere || moreOpen ? " bottom-active" : ""}`} onClick={onMore} aria-haspopup="dialog" aria-expanded={moreOpen}>
        <GridIcon size={22} />
        <span>More</span>
      </button>
    </nav>
  );
}

/**
 * A modal sheet: from the bottom on a phone, from the side on a wide screen.
 * A <dialog>, so focus is trapped and Escape closes it; a tap on the
 * backdrop does too.
 */
export function Sheet({ open, onClose, title, className = "", actions, children }: { open: boolean; onClose: () => void; title: string; className?: string; actions?: ReactNode; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    else if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={`sheet ${className}`}
      aria-label={title}
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="sheet-head">
        <h2>{title}</h2>
        <div className="sheet-actions">
          {actions}
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <CloseIcon />
          </button>
        </div>
      </div>
      <div className="sheet-body">{children}</div>
    </dialog>
  );
}

/** Every page, as big tiles; and where the tab bar's three are chosen. */
export function MoreSheet({ open, onClose, pins, toggle, reset }: { open: boolean; onClose: () => void } & ReturnType<typeof usePins>) {
  const { pathname } = useLocation();
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!open) setEditing(false);
  }, [open]);
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={editing ? "Choose the tab bar" : "All pages"}
      actions={
        <button type="button" className="btn btn-sm" onClick={() => setEditing((e) => !e)} aria-pressed={editing}>
          {editing ? "Done" : "Edit tab bar"}
        </button>
      }
    >
      {editing && (
        <p className="muted small sheet-hint">
          Pick {PIN_SLOTS} to sit beside Status ({pins.length} of {PIN_SLOTS} chosen).{" "}
          <button type="button" className="linkish" onClick={reset}>
            Reset
          </button>
        </p>
      )}
      <div className="page-grid">
        {PAGES.map((p) => {
          const pinned = pins.includes(p.to);
          if (editing) {
            const fixed = p.to === "/";
            const full = !pinned && pins.length >= PIN_SLOTS;
            return (
              <button
                key={p.to}
                type="button"
                className={`page-tile${pinned || fixed ? " page-tile-pinned" : ""}`}
                onClick={() => toggle(p.to)}
                disabled={fixed || full}
                aria-pressed={pinned || fixed}
                aria-label={`${pinned || fixed ? "Unpin" : "Pin"} ${p.label}`}
              >
                <p.icon size={24} />
                <span>{p.label}</span>
                <span className="page-tile-pin">{pinned || fixed ? <CheckIcon size={14} /> : <PinIcon size={14} />}</span>
              </button>
            );
          }
          return (
            <NavLink key={p.to} to={p.to} end={p.end} onClick={onClose} className={`page-tile${isAt(pathname, p) ? " page-tile-active" : ""}`}>
              <p.icon size={24} />
              <span>{p.label}</span>
            </NavLink>
          );
        })}
      </div>
    </Sheet>
  );
}
