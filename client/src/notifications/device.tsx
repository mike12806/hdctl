import { useCallback, useEffect, useMemo, useState } from "react";
import { api, post, send, type Device, type Devices, type PushResult } from "../api";
import { usePoll } from "../hooks";
import { ErrorNote, Loading, Pill } from "../components/ui";
import { currentSubscription, deviceLabel, endpointHash, keyMatches, permission, pushSupport, subscribe, unsubscribe } from "./browser";

/**
 * This browser and push: whether it's on, and turning it on or off. Shared by
 * the Notifications page and the bell's panel, so either can offer "turn on
 * notifications here" with the same steps.
 */

export const useDevices = () => usePoll(() => api<Devices>("/api/notify/devices"), 60_000);
export type DevicesPoll = ReturnType<typeof useDevices>;

export type DeviceState =
  /** iPhone or iPad in a Safari tab: push only works from the Home Screen app. */
  | { kind: "ios-install" }
  | { kind: "unsupported" }
  | { kind: "error"; error: unknown }
  | { kind: "loading" }
  | { kind: "blocked" }
  | { kind: "off" }
  /** Subscribed with a key the Worker no longer has: the push service refuses every push to it. */
  | { kind: "stale-key"; device: Device }
  /** Subscribed, but hdctl doesn't have it (removed, or the browser replaced its subscription). */
  | { kind: "unregistered" }
  | { kind: "on"; device: Device };

export const pushOutcome = (r: PushResult) =>
  r.ok ? "Sent. It should arrive within a few seconds." : r.gone ? `The push service says that subscription is gone, so hdctl forgot it: ${r.error}` : `The push service refused it: ${r.error}`;

export function useThisDevice(devices: DevicesPoll) {
  const support = useMemo(pushSupport, []);
  const [local, setLocal] = useState<{
    permission: NotificationPermission | "unsupported";
    endpoint: string | null;
    hash: string | null;
    /** The key this browser subscribed with, if it says. */
    key: ArrayBuffer | null;
    checked: boolean;
  }>({ permission: permission(), endpoint: null, hash: null, key: null, checked: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [note, setNote] = useState<string | null>(null);

  const refreshLocal = useCallback(async () => {
    const sub = await currentSubscription();
    setLocal({
      permission: permission(),
      endpoint: sub?.endpoint ?? null,
      hash: sub ? await endpointHash(sub.endpoint) : null,
      key: sub?.options?.applicationServerKey ?? null,
      checked: true,
    });
  }, []);
  useEffect(() => {
    void refreshLocal();
  }, [refreshLocal]);

  const mine = devices.data?.devices.find((d) => d.endpointHash === local.hash) ?? null;

  let state: DeviceState;
  if (support.kind !== "supported") state = { kind: support.kind };
  else if (devices.error) state = { kind: "error", error: devices.error };
  else if (!devices.data || !local.checked) state = { kind: "loading" };
  else if (local.permission === "denied") state = { kind: "blocked" };
  else if (!local.hash) state = { kind: "off" };
  else if (mine && !keyMatches(local.key, devices.data.publicKey)) state = { kind: "stale-key", device: mine };
  else if (!mine) state = { kind: "unregistered" };
  else state = { kind: "on", device: mine };

  async function act(what: () => Promise<string | null>) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      setNote(await what());
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
      await Promise.all([refreshLocal(), devices.reload()]);
    }
  }

  const turnOn = () =>
    act(async () => {
      const key = devices.data?.publicKey ?? (await api<Devices>("/api/notify/devices")).publicKey;
      // Nothing awaited before subscribe(): iOS only asks for permission straight from the tap.
      const before = local.endpoint;
      const sub = await subscribe(key);
      // A new subscription in place of an old one (a new key) keeps the device's preferences.
      const replaces = before && before !== sub.endpoint ? before : undefined;
      const res = await post<{ confirmation: PushResult | null }>("/api/notify/devices", { subscription: sub.toJSON(), label: deviceLabel(), replaces });
      if (!res.confirmation) return "This device is registered again.";
      return res.confirmation.ok ? "Notifications are on. A confirmation is on its way to this device." : `Registered, but the push service refused the confirmation: ${res.confirmation.error}`;
    });
  const turnOff = () =>
    act(async () => {
      await unsubscribe();
      if (mine) await send("DELETE", `/api/notify/devices/${mine.id}`);
      return "Turned off. hdctl won't push to this device any more.";
    });
  const test = (d: Device) => act(async () => pushOutcome(await post<PushResult>(`/api/notify/devices/${d.id}/test`)));

  return { state, hash: local.hash, busy, error, note, turnOn, turnOff, test };
}

export type ThisDevice = ReturnType<typeof useThisDevice>;

/** Whether this device needs a tap to start getting notifications. */
export const wantsTurningOn = (s: DeviceState) => s.kind === "off" || s.kind === "stale-key" || s.kind === "unregistered" || s.kind === "ios-install";

/** Turning on, in a sentence and a button: for the bell's panel and the top of the incident list. Nothing once it's on. */
export function TurnOnPrompt({ device }: { device: ThisDevice }) {
  const { state, busy, turnOn, note, error } = device;
  return (
    <>
      {wantsTurningOn(state) &&
        (state.kind === "ios-install" ? (
          <div className="prompt">
            <span>
              <strong>Get notifications on this iPhone</strong>
              <span className="muted small">In Safari tap Share, then Add to Home Screen, and open hdctl from there.</span>
            </span>
          </div>
        ) : (
          <div className="prompt">
            <span>
              <strong>{state.kind === "off" ? "Notifications are off on this device" : state.kind === "stale-key" ? "This device needs subscribing again" : "hdctl doesn't have this device"}</strong>
              <span className="muted small">{state.kind === "off" ? "Get a push the moment something breaks." : "Its preferences stay."}</span>
            </span>
            <button type="button" className="btn btn-primary" onClick={() => void turnOn()} disabled={busy}>
              {busy ? "Turning on…" : "Turn on"}
            </button>
          </div>
        ))}
      {note && (
        <div className="note note-ok small" role="status">
          <span>{note}</span>
        </div>
      )}
      <ErrorNote error={error} />
    </>
  );
}

/** The whole story for this device, on the Settings tab. */
export function ThisDeviceCard({ device }: { device: ThisDevice }) {
  const { state, busy, turnOn, turnOff, test, note, error } = device;
  let body;
  switch (state.kind) {
    case "ios-install":
      body = (
        <div className="note note-setup">
          <strong>Add hdctl to your Home Screen</strong>
          <span>On iPhone and iPad, notifications only reach the Home Screen app. In Safari tap Share, then Add to Home Screen, open hdctl from there, and turn them on.</span>
        </div>
      );
      break;
    case "unsupported":
      body = <p className="muted">This browser can&apos;t receive push notifications.</p>;
      break;
    case "error":
      body = <ErrorNote error={state.error} />;
      break;
    case "loading":
      body = <Loading what="this device's notification settings" />;
      break;
    case "blocked":
      body = (
        <div className="note note-error">
          <strong>Blocked</strong>
          <span>Notifications are blocked for hdctl in this browser. Allow them in its site settings, then reload this page.</span>
        </div>
      );
      break;
    case "off":
      body = (
        <div className="device-state">
          <span>Notifications are off on this device.</span>
          <button type="button" className="btn btn-primary" onClick={() => void turnOn()} disabled={busy}>
            {busy ? "Turning on…" : "Turn on notifications"}
          </button>
        </div>
      );
      break;
    case "stale-key":
      body = (
        <div className="device-state">
          <span>This device subscribed with an earlier key, so the push service refuses hdctl&apos;s notifications to it. Turn them on again to resubscribe; its preferences stay.</span>
          <button type="button" className="btn btn-primary" onClick={() => void turnOn()} disabled={busy}>
            {busy ? "Turning on…" : "Turn on again"}
          </button>
        </div>
      );
      break;
    case "unregistered":
      body = (
        <div className="device-state">
          <span>This browser is subscribed, but hdctl doesn&apos;t have it (it was removed, or the browser replaced its subscription).</span>
          <button type="button" className="btn btn-primary" onClick={() => void turnOn()} disabled={busy}>
            Register this device
          </button>
        </div>
      );
      break;
    case "on":
      body = (
        <div className="device-state">
          <span>
            <Pill tone="good">on</Pill> <strong>{state.device.label}</strong>
          </span>
          <span className="device-actions">
            <button type="button" className="btn" onClick={() => void test(state.device)} disabled={busy}>
              Send a test
            </button>
            <button type="button" className="btn" onClick={() => void turnOff()} disabled={busy}>
              Turn off
            </button>
          </span>
        </div>
      );
      break;
  }
  return (
    <section className="group">
      <h2 className="group-title">This device</h2>
      {body}
      {note && (
        <div className="note note-ok small" role="status">
          <span>{note}</span>
        </div>
      )}
      <ErrorNote error={error} />
    </section>
  );
}
