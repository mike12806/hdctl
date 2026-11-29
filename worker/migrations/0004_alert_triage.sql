-- Alert triage (src/notify/triage.ts): when an incident opens, hdctl gathers
-- facts from each system's own API (the incident's own history, what else is
-- wrong, node and host pressure, recent OOM kills) and asks Workers AI for a
-- likely cause, a next step, and whether it looks like noise. What it said is
-- kept with the incident, as of when it said it.

-- The model's verdict: 'noise' (transient, fixes itself) or 'real'; null when
-- no model answered (unavailable, over the daily cap, unusable reply).
ALTER TABLE incidents ADD COLUMN triage_verdict TEXT CHECK (triage_verdict IN ('noise', 'real'));
-- One sentence each: the likely cause (citing a fact) and the first thing to check.
ALTER TABLE incidents ADD COLUMN triage_cause TEXT;
ALTER TABLE incidents ADD COLUMN triage_next TEXT;
-- A short label shared by incidents that opened together with one likely cause.
ALTER TABLE incidents ADD COLUMN triage_group TEXT;
-- Computed, never the model's: "opened 5 times in 7 days, 4 over within 15 min".
ALTER TABLE incidents ADD COLUMN triage_history TEXT;
-- 1 when both the model and the history call it noise and it isn't critical:
-- devices that allow it get its opening push quietly.
ALTER TABLE incidents ADD COLUMN triage_noise INTEGER NOT NULL DEFAULT 0;
-- Which model answered, or 'history' when only the computed facts are there.
ALTER TABLE incidents ADD COLUMN triage_by TEXT;
ALTER TABLE incidents ADD COLUMN triage_at INTEGER;

-- Per device: take likely-noise warnings quietly (no sound or vibration).
-- On by default; critical is never quiet.
ALTER TABLE push_subscriptions ADD COLUMN quiet_noise INTEGER NOT NULL DEFAULT 1;

-- Model calls per UTC day, each claimed before it's made, so the daily cap
-- holds across overlapping cron runs.
CREATE TABLE ai_usage (
  day   TEXT    PRIMARY KEY,
  calls INTEGER NOT NULL
);
