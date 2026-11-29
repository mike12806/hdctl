import { describe, expect, it } from "vitest";
import { parseAnswers, parsePressure, replyText, summarizeHistory } from "../src/notify/triage";

/** The pure parts of triage: what's computed, and how strictly a model's reply is read. */

const MIN = 60_000;

describe("summarizeHistory", () => {
  it("says a first occurrence is one", () => {
    expect(summarizeHistory([])).toMatchObject({ earlier: 0, line: "First time in 7 days.", flappy: false });
  });

  it("calls something that keeps clearing by itself a flapper, from three times on", () => {
    const quick = (n: number) => Array.from({ length: n }, (_, i) => ({ first_seen_at: i * 60 * MIN, resolved_at: i * 60 * MIN + 4 * MIN }));
    expect(summarizeHistory(quick(2)).flappy).toBe(false);
    expect(summarizeHistory(quick(3))).toMatchObject({ flappy: true, line: "Opened 3 times before in 7 days; 3 of 3 over within 15 min (typically 4 min)." });
  });

  it("doesn't call it a flapper when most occurrences lasted, or are still open", () => {
    const rows = [
      { first_seen_at: 0, resolved_at: 3 * MIN },
      { first_seen_at: 0, resolved_at: 3 * 60 * MIN },
      { first_seen_at: 0, resolved_at: 5 * 60 * MIN },
    ];
    expect(summarizeHistory(rows)).toMatchObject({ quick: 1, flappy: false, line: "Opened 3 times before in 7 days; 1 of 3 over within 15 min (typically 3 h)." });
    expect(summarizeHistory([{ first_seen_at: 0, resolved_at: null }])).toMatchObject({ line: "Opened once before in 7 days.", flappy: false });
  });
});

describe("reading the model's reply", () => {
  it("takes the chat shape, the older { response } shape, and a JSON object either way", () => {
    expect(replyText({ choices: [{ message: { content: "x", reasoning_content: "y" } }] })).toBe("x");
    expect(replyText({ response: "z" })).toBe("z");
    expect(replyText({ response: { alerts: [] } })).toBe('{"alerts":[]}');
    expect(replyText(null)).toBe("");
  });

  it("keeps only well-formed answers about the alerts it was asked about", () => {
    const text = `Sure! \`\`\`json
{"alerts":[
  {"id":1,"verdict":"real","cause":"  k8node3   is at 94% memory. ","next":"Check k8node3.","group":"k8node3 memory"},
  {"id":2,"verdict":"bad","cause":"c","next":"n"},
  {"id":3,"verdict":"noise","cause":"","next":"n"},
  {"id":99,"verdict":"real","cause":"c","next":"n"},
  {"id":4,"verdict":"noise","cause":"Flaps.","next":"Ignore.","group":"K8NODE3 MEMORY"},
  {"id":5,"verdict":"real","cause":"c","next":"n","group":"alone"}
]}
\`\`\``;
    const out = parseAnswers(text, [1, 2, 3, 4, 5]);
    expect([...out!.keys()]).toEqual([1, 4, 5]);
    expect(out!.get(1)).toEqual({ verdict: "real", cause: "k8node3 is at 94% memory.", next: "Check k8node3.", group: "k8node3 memory" });
    expect(out!.get(4)!.group).toBe("K8NODE3 MEMORY"); // the same group, whatever the case
    expect(out!.get(5)!.group).toBeNull(); // a group of one is no group
  });

  it("gives up on anything that isn't the JSON asked for", () => {
    for (const text of ["", "no idea", "{not json}", '{"alerts": "none"}', '{"alerts":[{"id":1,"verdict":"maybe","cause":"c","next":"n"}]}']) {
      expect(parseAnswers(text, [1]), text).toBeNull();
    }
  });

  it("clips what it keeps", () => {
    const long = "x".repeat(500);
    const out = parseAnswers(JSON.stringify({ alerts: [{ id: 1, verdict: "real", cause: long, next: long, group: long }] }), [1])!;
    expect(out.get(1)!.cause).toHaveLength(180);
    expect(out.get(1)!.next).toHaveLength(180);
  });
});

describe("parsePressure", () => {
  it("rounds node use to percent and gathers pressure, OOM kills and restarts", () => {
    const s = (metric: Record<string, string>, value: number) => ({ metric, value });
    expect(
      parsePressure([
        s({ m: "mem", nodename: "k8node10" }, 0.5),
        s({ m: "mem", nodename: "k8node9" }, 0.876),
        s({ m: "disk", nodename: "k8node9" }, 0.31),
        s({ m: "pressure", node: "k8node9", condition: "DiskPressure" }, 1),
        s({ m: "oom", namespace: "a", pod: "p", container: "c" }, 1),
        s({ m: "restarts", namespace: "a", pod: "p" }, 2.97),
      ]),
    ).toEqual({
      nodes: [
        { node: "k8node9", cpuPct: null, memPct: 88, diskPct: 31, conditions: ["DiskPressure"] },
        { node: "k8node10", cpuPct: null, memPct: 50, diskPct: null, conditions: [] },
      ],
      oomKilled: ["a/p (c)"],
      restarting: [{ pod: "a/p", restarts30m: 3 }],
    });
  });
});
