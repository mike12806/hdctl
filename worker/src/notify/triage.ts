import type { Env } from "../env";
import { NotConfigured } from "../errors";
import { query, type Sample } from "../integrations/prometheus";
import * as pve from "../integrations/proxmox";
import { span } from "./span";
import type { IncidentRow, NotifyEvent } from "./incidents";

/**
 * Triage: when incidents open, say what probably caused them, what to check
 * first, which ones share a cause, and whether one looks like noise.
 *
 * Same rules as BabyTracker's Workers AI features (its src/scheduled/
 * feedingTrend.ts), for the same reasons:
 *
 * 1. **The facts are gathered here, never by the model.** Each comes from its
 *    system's own API, read now: the incident's own history (D1, hdctl's
 *    record), what else is wrong, Kubernetes node CPU/memory/disk, pressure
 *    conditions and OOM kills (Prometheus, their system of record), and
 *    Proxmox host load (each host's API). The model is handed finished,
 *    rounded figures and asked only to judge and to write two sentences.
 * 2. **The model can soften a push, never invent, cancel or delay one past
 *    its budget.** Incidents are opened and resolved by the feeds alone. A
 *    model that's down, slow, over the daily cap or babbling costs the
 *    annotation, never the alert. A push goes out quietly (no sound) only
 *    when the model calls it noise *and* its own history agrees (it opened
 *    and cleared by itself repeatedly this week) *and* it isn't critical, and
 *    only to devices that allow it.
 * 3. **Cheap by construction.** One call per cron run that opened something
 *    (not per incident, not per run), a hard daily cap claimed in D1 before
 *    each call, and nothing on page loads: what it said is stored with the
 *    incident.
 *
 * Alert text comes from the systems themselves (Alertmanager annotations, Argo
 * CD messages) and goes to the model as data. Whatever it says only ever
 * annotates, groups, or quiets a non-critical push the history already calls a
 * flapper, so a hostile annotation can't hide an outage.
 */

/**
 * The models, in order. Gemma 4 26B (an MoE, 4B active) for judgement and
 * prose; then an older, smaller, non-thinking Llama that answers in a
 * different shape, so it's unlikely to fail the same way at the same time
 * (BabyTracker's dailyNote.ts, NOTE_MODEL_CHAIN, has the history of why).
 *
 * Cost, from Workers AI's price list (2026-11): Gemma 4 26B is 9,091 neurons
 * per million input tokens and 27,273 per million output. A call here is
 * about 3k tokens in and up to ~1.5k out (it thinks before it answers), so
 * about 70 neurons at most; DAILY_CALL_CAP of them is ~3,500 of the account's
 * 10,000 free neurons a day, shared with BabyTracker.
 */
export const TRIAGE_MODELS = ["@cf/google/gemma-4-26b-a4b-it", "@cf/meta/llama-3.1-8b-instruct-fp8-fast"];
/** Model calls per UTC day, fallback attempts included. Past it, triage is the computed history alone. */
export const DAILY_CALL_CAP = 50;
/** Generous: a thinking model spends its reasoning out of the same allowance (BabyTracker lost a fortnight of notes to 120). */
const MAX_REPLY_TOKENS = 1500;
/** The whole model budget, fallback included: the pushes wait for it. */
export const MODEL_BUDGET_MS = 20_000;
/** Gathering the facts: Prometheus and the Proxmox hosts, in parallel. */
const FACTS_BUDGET_MS = 8_000;
/** New incidents judged per call, most severe first; a lab-wide burst doesn't need each one explained. */
export const MAX_PER_CALL = 8;

const MIN = 60_000;
const HISTORY_MS = 7 * 24 * 60 * MIN;
/** An occurrence over this soon after it opened fixed itself, as far as anyone could tell. */
const QUICK_MS = 15 * MIN;
/** Earlier occurrences this week before history can call something a flapper. */
export const FLAPPY_MIN = 3;
/** ...and the share of them that were over within QUICK_MS. */
const FLAPPY_SHARE = 2 / 3;
/** What else is wrong: open now, or over within this long. */
const CONTEXT_MS = 30 * MIN;

// --- History: computed, never the model's ---------------------------------------------

export interface History {
  /** Earlier occurrences of the same key in the last 7 days (that were pushed). */
  earlier: number;
  /** Of those, the ones over, and over within QUICK_MS. */
  resolved: number;
  quick: number;
  /** "Opened 5 times before in 7 days; 4 of 5 over within 15 min (typically 3 min)." */
  line: string;
  /** It keeps clearing by itself: the history half of calling it noise. */
  flappy: boolean;
}

export function summarizeHistory(rows: { first_seen_at: number; resolved_at: number | null }[]): History {
  const durations = rows.filter((r) => r.resolved_at !== null).map((r) => r.resolved_at! - r.first_seen_at);
  const quick = durations.filter((d) => d <= QUICK_MS).length;
  const earlier = rows.length;
  if (!earlier) return { earlier, resolved: 0, quick: 0, line: "First time in 7 days.", flappy: false };
  const sorted = [...durations].sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)]! : null;
  const times = earlier === 1 ? "once" : `${earlier} times`;
  const over = durations.length ? `; ${quick} of ${durations.length} over within 15 min${median !== null ? ` (typically ${span(median)})` : ""}` : "";
  return {
    earlier,
    resolved: durations.length,
    quick,
    line: `Opened ${times} before in 7 days${over}.`,
    flappy: earlier >= FLAPPY_MIN && durations.length > 0 && quick / durations.length >= FLAPPY_SHARE,
  };
}

async function histories(env: Env, incidents: IncidentRow[], now: number): Promise<Map<number, History>> {
  const { results } = await env.DB.prepare(
    `SELECT key, first_seen_at, resolved_at FROM incidents
      WHERE key IN (SELECT value FROM json_each(?1)) AND id NOT IN (SELECT value FROM json_each(?2))
        AND first_seen_at > ?3 AND notified_at IS NOT NULL`,
  )
    .bind(JSON.stringify(incidents.map((i) => i.key)), JSON.stringify(incidents.map((i) => i.id)), now - HISTORY_MS)
    .all<{ key: string; first_seen_at: number; resolved_at: number | null }>();
  return new Map(incidents.map((i) => [i.id, summarizeHistory(results.filter((r) => r.key === i.key))]));
}

// --- Facts from each system's own API ---------------------------------------------------

/** The same tagging trick as integrations/prometheus.ts: one query, sub-expressions told apart by `m`. */
const tag = (m: string, expr: string) => `label_replace(${expr}, "m", "${m}", "", "")`;
const NODE = `job="node-exporter"`;
const ROOT_FS = `mountpoint="/",fstype!~"tmpfs|overlay|rootfs"`;
const BY_NODENAME = `* on (instance) group_left (nodename) node_uname_info{${NODE}}`;

/** Kubernetes nodes and pods, from Prometheus: the system of record for what exists only as metrics. */
export const PRESSURE_QUERY = [
  tag("mem", `(1 - node_memory_MemAvailable_bytes{${NODE}} / node_memory_MemTotal_bytes{${NODE}}) ${BY_NODENAME}`),
  tag("cpu", `(1 - avg by (instance) (rate(node_cpu_seconds_total{${NODE},mode="idle"}[5m]))) ${BY_NODENAME}`),
  tag("disk", `(1 - node_filesystem_avail_bytes{${NODE},${ROOT_FS}} / node_filesystem_size_bytes{${NODE},${ROOT_FS}}) ${BY_NODENAME}`),
  tag("pressure", `kube_node_status_condition{condition=~"MemoryPressure|DiskPressure|PIDPressure",status="true"} == 1`),
  tag("oom", `(kube_pod_container_status_last_terminated_reason{reason="OOMKilled"} == 1) and on (namespace, pod, container) (increase(kube_pod_container_status_restarts_total[30m]) > 0)`),
  tag("restarts", `topk(5, increase(kube_pod_container_status_restarts_total[30m]) >= 1)`),
].join(" or ");

const pct = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? Math.round(v * 100) : null);

export interface KubeFacts {
  nodes: { node: string; cpuPct: number | null; memPct: number | null; diskPct: number | null; conditions: string[] }[];
  oomKilled: string[];
  restarting: { pod: string; restarts30m: number }[];
}

export function parsePressure(samples: Sample[]): KubeFacts {
  const nodes = new Map<string, KubeFacts["nodes"][number]>();
  const node = (name: string) => {
    if (!nodes.has(name)) nodes.set(name, { node: name, cpuPct: null, memPct: null, diskPct: null, conditions: [] });
    return nodes.get(name)!;
  };
  const oomKilled: string[] = [];
  const restarting: KubeFacts["restarting"] = [];
  for (const s of samples) {
    const l = s.metric;
    if (l.m === "mem" && l.nodename) node(l.nodename).memPct = pct(s.value);
    else if (l.m === "cpu" && l.nodename) node(l.nodename).cpuPct = pct(s.value);
    else if (l.m === "disk" && l.nodename) node(l.nodename).diskPct = pct(s.value);
    else if (l.m === "pressure" && l.node && l.condition) node(l.node).conditions.push(l.condition);
    else if (l.m === "oom") oomKilled.push(`${l.namespace}/${l.pod} (${l.container})`);
    else if (l.m === "restarts") restarting.push({ pod: `${l.namespace}/${l.pod}`, restarts30m: Math.round(s.value) });
  }
  return { nodes: [...nodes.values()].sort((a, b) => a.node.localeCompare(b.node, undefined, { numeric: true })), oomKilled: oomKilled.slice(0, 10), restarting };
}

/** Proxmox hosts' own load, from each host's API. */
type HostFact = { host: string; cpuPct: number | null; memPct: number | null } | { host: string; unavailable: string };

async function hostFacts(env: Env): Promise<HostFact[]> {
  const hosts = await pve.overview(env);
  return hosts.flatMap((h): HostFact[] =>
    h.error
      ? [{ host: h.name, unavailable: h.error.slice(0, 120) }]
      : h.nodes.map((n) => ({ host: n.node, cpuPct: pct(n.cpu), memPct: n.maxmem ? pct(n.mem / n.maxmem) : null })),
  );
}

const why = (err: unknown) => (err instanceof NotConfigured ? "not configured" : err instanceof Error ? err.message : String(err)).slice(0, 160);

/** Resolve within `ms`, or reject; the work itself isn't cancelled, only no longer waited for. */
async function within<T>(ms: number, p: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms)))]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface ContextRow {
  id: number;
  source: string;
  severity: string;
  title: string;
  first_seen_at: number;
  resolved_at: number | null;
  resolution: string | null;
}

export interface Facts {
  newAlerts: { id: number; source: string; severity: string; title: string; detail: string; history: string }[];
  alsoWrongNow: { source: string; severity: string; title: string; for: string }[];
  justRecovered: { title: string; how: string | null; ago: string }[];
  kubernetes: KubeFacts | { unavailable: string };
  proxmoxHosts: HostFact[] | { unavailable: string };
}

async function gatherFacts(env: Env, incidents: IncidentRow[], hist: Map<number, History>, now: number): Promise<Facts> {
  const [context, kubernetes, proxmoxHosts] = await Promise.all([
    env.DB.prepare(
      `SELECT id, source, severity, title, first_seen_at, resolved_at, resolution FROM incidents
        WHERE notified_at IS NOT NULL AND id NOT IN (SELECT value FROM json_each(?1)) AND (resolved_at IS NULL OR resolved_at > ?2)
        ORDER BY first_seen_at DESC LIMIT 20`,
    )
      .bind(JSON.stringify(incidents.map((i) => i.id)), now - CONTEXT_MS)
      .all<ContextRow>()
      .then((r) => r.results),
    within(FACTS_BUDGET_MS, query(env, PRESSURE_QUERY), "Prometheus").then(parsePressure, (err) => ({ unavailable: why(err) })),
    within(FACTS_BUDGET_MS, hostFacts(env), "Proxmox").catch((err) => ({ unavailable: why(err) })),
  ]);
  return {
    newAlerts: incidents.map((i) => ({ id: i.id, source: i.source, severity: i.severity, title: i.title, detail: i.body, history: hist.get(i.id)!.line })),
    alsoWrongNow: context.filter((c) => c.resolved_at === null).map((c) => ({ source: c.source, severity: c.severity, title: c.title, for: span(now - c.first_seen_at) })),
    justRecovered: context.filter((c) => c.resolved_at !== null).map((c) => ({ title: c.title, how: c.resolution, ago: span(now - c.resolved_at!) })),
    kubernetes,
    proxmoxHosts,
  };
}

// --- The model ---------------------------------------------------------------------------

export const SYSTEM_PROMPT = `You triage alerts for a home lab: a small k3s Kubernetes cluster running on Proxmox hosts, where memory and CPU are often tight.
You get the NEW alerts and facts that code gathered from each system's own API: each alert's history this week, what else is wrong or just recovered, Kubernetes node CPU/memory/disk use and pressure conditions, containers OOM-killed or restarting in the last 30 minutes, and Proxmox host load. A fact may say its source couldn't be read.
Rules:
- Use only these facts. Never invent hosts, pods, numbers or causes. If no fact explains an alert, its cause is "Unclear from the available facts."
- verdict: "noise" only when the facts suggest it is transient and needs no action, for example it has fired and cleared on its own repeatedly this week. Otherwise "real". When unsure, "real".
- cause: one short sentence giving the most likely cause and the fact it rests on.
- next: one short imperative sentence: the first thing to check or do.
- group: a 2 to 5 word label for a cause shared with other NEW alerts, written identically for each of them (for example "k8node3 out of memory"), or "" when it shares no cause with another new alert.
Reply with JSON only, no other text: {"alerts":[{"id":<id>,"verdict":"real","cause":"...","next":"...","group":""}]}`;

export interface Answer {
  verdict: "noise" | "real";
  cause: string;
  next: string;
  group: string | null;
}

/** Workers AI answers chat models in the OpenAI shape (choices[0].message.content) and older ones as { response }. */
export function replyText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  const r = raw as { choices?: { message?: { content?: unknown } }[]; response?: unknown } | null;
  const content = r?.choices?.[0]?.message?.content ?? r?.response;
  if (typeof content === "string") return content;
  return content && typeof content === "object" ? JSON.stringify(content) : "";
}

const sentence = (s: unknown, max: number) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, max) : "");

/**
 * The model's answers, for the ids it was asked about only, each field
 * checked and clipped; null when nothing usable came back. A group label
 * only one incident carries is dropped: a group is a shared cause.
 */
export function parseAnswers(text: string, ids: number[]): Map<number, Answer> | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const list = (parsed as { alerts?: unknown })?.alerts;
  if (!Array.isArray(list)) return null;
  const out = new Map<number, Answer>();
  for (const a of list as Record<string, unknown>[]) {
    const id = typeof a?.id === "number" ? a.id : Number(a?.id);
    if (!ids.includes(id) || out.has(id)) continue;
    if (a.verdict !== "noise" && a.verdict !== "real") continue;
    const cause = sentence(a.cause, 180);
    const next = sentence(a.next, 180);
    if (!cause || !next) continue;
    out.set(id, { verdict: a.verdict, cause, next, group: sentence(a.group, 48) || null });
  }
  const counts = new Map<string, number>();
  for (const a of out.values()) if (a.group) counts.set(a.group.toLowerCase(), (counts.get(a.group.toLowerCase()) ?? 0) + 1);
  for (const a of out.values()) if (a.group && (counts.get(a.group.toLowerCase()) ?? 0) < 2) a.group = null;
  return out.size ? out : null;
}

export const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

/** Claim one model call against today's cap. False once the cap is reached. */
export async function claimCall(env: Env, now: number): Promise<boolean> {
  const row = await env.DB.prepare(
    `INSERT INTO ai_usage (day, calls) VALUES (?1, 1)
     ON CONFLICT (day) DO UPDATE SET calls = calls + 1 WHERE ai_usage.calls < ?2
     RETURNING calls`,
  )
    .bind(utcDay(now), DAILY_CALL_CAP)
    .first<{ calls: number }>();
  return row !== null;
}

export async function aiUsage(env: Env, now: number) {
  const row = await env.DB.prepare("SELECT calls FROM ai_usage WHERE day = ?1").bind(utcDay(now)).first<{ calls: number }>();
  return { enabled: typeof env.AI?.run === "function", callsToday: row?.calls ?? 0, cap: DAILY_CALL_CAP };
}

async function ask(env: Env, facts: Facts, ids: number[], now: number): Promise<{ model: string; answers: Map<number, Answer> } | { reasons: string[] }> {
  const reasons: string[] = [];
  const deadline = Date.now() + MODEL_BUDGET_MS;
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `Facts (JSON):\n${JSON.stringify(facts)}` },
  ];
  for (const model of TRIAGE_MODELS) {
    const left = deadline - Date.now();
    if (left < 1_000) {
      reasons.push(`${model}: no time left`);
      break;
    }
    if (!(await claimCall(env, now))) {
      reasons.push(`daily cap of ${DAILY_CALL_CAP} calls reached`);
      break;
    }
    try {
      const raw = await within(left, env.AI!.run(model, { messages, max_tokens: MAX_REPLY_TOKENS, temperature: 0.2 }), model);
      const answers = parseAnswers(replyText(raw), ids);
      if (answers) return { model, answers };
      reasons.push(`${model}: no usable answer`);
    } catch (err) {
      reasons.push(`${model}: ${why(err)}`);
    }
  }
  return { reasons };
}

// --- Putting it together -----------------------------------------------------------------

const SEVERITY_ORDER: Record<string, number> = { critical: 0, warning: 1, info: 2 };

/**
 * Triage this run's newly opened incidents, before they're pushed, and store
 * what was found with each. Returns the events with their incidents as now
 * stored, so delivery sees the triage. Never throws: triage that fails leaves
 * the events as they were.
 */
export async function triage(env: Env, events: NotifyEvent[], now: number): Promise<NotifyEvent[]> {
  const opened = events.filter((e) => e.kind === "open").map((e) => e.incident);
  if (!opened.length) return events;
  try {
    const hist = await histories(env, opened, now);
    const judged = [...opened].sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 3) - (SEVERITY_ORDER[b.severity] ?? 3)).slice(0, MAX_PER_CALL);
    let model: string | null = null;
    let answers = new Map<number, Answer>();
    let reasons: string[] = [];
    if (typeof env.AI?.run === "function") {
      const facts = await gatherFacts(env, judged, hist, now);
      const result = await ask(env, facts, judged.map((i) => i.id), now);
      if ("answers" in result) ({ model, answers } = result);
      else reasons = result.reasons;
    } else reasons = ["Workers AI isn't bound"];

    const updated = new Map<number, IncidentRow>();
    for (const i of opened) {
      const h = hist.get(i.id)!;
      const a = answers.get(i.id) ?? null;
      const noise = a?.verdict === "noise" && h.flappy && i.severity !== "critical";
      const row = await env.DB.prepare(
        `UPDATE incidents SET triage_verdict = ?2, triage_cause = ?3, triage_next = ?4, triage_group = ?5, triage_history = ?6,
           triage_noise = ?7, triage_by = ?8, triage_at = ?9
         WHERE id = ?1 RETURNING *`,
      )
        .bind(i.id, a?.verdict ?? null, a?.cause ?? null, a?.next ?? null, a?.group ?? null, h.line, noise ? 1 : 0, a ? model : "history", now)
        .first<IncidentRow>();
      if (row) updated.set(i.id, row);
    }
    console.log(
      JSON.stringify({
        msg: "triage",
        model,
        judged: judged.length,
        answered: answers.size,
        noise: [...updated.values()].filter((r) => r.triage_noise === 1).map((r) => r.key),
        groups: [...new Set([...answers.values()].map((a) => a.group).filter(Boolean))],
        ...(reasons.length ? { fellBack: reasons } : {}),
      }),
    );
    return events.map((e) => (e.kind === "open" && updated.has(e.incident.id) ? { ...e, incident: updated.get(e.incident.id)! } : e));
  } catch (err) {
    console.error(JSON.stringify({ msg: "triage failed", error: err instanceof Error ? (err.stack ?? err.message) : String(err) }));
    return events;
  }
}
