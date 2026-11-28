import { useCallback, useEffect, useState } from "react";
import { Route, Routes, useLocation } from "react-router-dom";
import { NEW_BUILD_EVENT, api } from "./api";
import { reloadPage } from "./reload";
import { StatusPage } from "./pages/Status";
import { MetricsPage } from "./pages/Metrics";
import { ArgoPage } from "./pages/Argo";
import { ProxmoxPage } from "./pages/Proxmox";
import { UnifiPage } from "./pages/Unifi";
import { DnsPage } from "./pages/Dns";
import { KumaPage } from "./pages/Kuma";
import { ActionsPage } from "./pages/Actions";
import { PullsPage } from "./pages/Pulls";
import { AuditPage } from "./pages/Audit";
import { NotificationsPage } from "./pages/Notifications";
import { IncidentFeedProvider, useIncidentFeed } from "./notifications/feed";
import { HealthButton, NotificationsPanel, PanelOpener } from "./notifications/Panel";
import { BottomBar, MoreSheet, TopTabs, usePins } from "./nav";

export function App() {
  return (
    <IncidentFeedProvider>
      <Shell />
    </IncidentFeedProvider>
  );
}

/** The browser tab says how many problems there are, so a glance at the tab strip is enough. */
function TabTitle() {
  const feed = useIncidentFeed();
  const n = feed.data?.open.length ?? 0;
  useEffect(() => {
    document.title = n ? `(${n}) hdctl` : "hdctl";
  }, [n]);
  return null;
}

function Shell() {
  const [email, setEmail] = useState<string | null>(null);
  const [newBuild, setNewBuild] = useState(false);
  useEffect(() => {
    api<{ email: string }>("/api/me").then((m) => setEmail(m.email), () => setEmail(null));
  }, []);

  // A deploy happened while this tab was open: reload onto the new bundle,
  // unless a confirmation dialog is open (then ask, so nothing is lost).
  useEffect(() => {
    const onNewBuild = () => {
      // The navigation sheets hold nothing typed: only a confirmation dialog counts.
      if (document.querySelector("dialog[open]:not(.sheet)")) setNewBuild(true);
      else reloadPage();
    };
    window.addEventListener(NEW_BUILD_EVENT, onNewBuild);
    return () => window.removeEventListener(NEW_BUILD_EVENT, onNewBuild);
  }, []);

  // Back/forward navigation can restore this page from the browser's memory
  // (bfcache) with whatever it showed back then. Reload it instead.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => e.persisted && reloadPage();
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  const pins = usePins();
  const [sheet, setSheet] = useState<"more" | "notifications" | null>(null);
  const close = () => setSheet(null);
  const openPanel = useCallback(() => setSheet("notifications"), []);
  // A sheet left open would cover the page just navigated to.
  const { pathname } = useLocation();
  useEffect(() => setSheet(null), [pathname]);

  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="hdctl home">
          <span className="brand-prompt">❯</span>
          <span className="brand-name">hdctl</span>
          <span className="brand-sub">home data center</span>
        </a>
        <TopTabs />
        <HealthButton open={sheet === "notifications"} onOpen={openPanel} />
        <div className="whoami" title="Signed in through Cloudflare Access">
          {email ?? ""}
        </div>
      </header>
      {newBuild && (
        <div className="note note-setup banner" role="status">
          <strong>hdctl was updated</strong>
          <span>Reload to load the new version.</span>
          <button className="btn btn-sm btn-primary" onClick={reloadPage}>
            Reload
          </button>
        </div>
      )}
      <main className="content">
        <PanelOpener.Provider value={openPanel}>
        <Routes>
          <Route path="/" element={<StatusPage />} />
          <Route path="/metrics" element={<MetricsPage />} />
          <Route path="/argo" element={<ArgoPage />} />
          <Route path="/proxmox" element={<ProxmoxPage />} />
          <Route path="/unifi" element={<UnifiPage />} />
          <Route path="/dns" element={<DnsPage />} />
          <Route path="/uptime" element={<KumaPage />} />
          <Route path="/actions" element={<ActionsPage />} />
          <Route path="/pulls" element={<PullsPage />} />
          <Route path="/notifications" element={<NotificationsPage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="*" element={<StatusPage />} />
        </Routes>
        </PanelOpener.Provider>
      </main>
      <BottomBar pins={pins.pins} moreOpen={sheet === "more"} onMore={() => setSheet("more")} />
      <MoreSheet open={sheet === "more"} onClose={close} {...pins} />
      <NotificationsPanel open={sheet === "notifications"} onClose={close} />
      <TabTitle />
    </div>
  );
}
