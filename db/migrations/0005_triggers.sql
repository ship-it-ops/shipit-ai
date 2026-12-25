-- 0005_triggers.sql: what starts a run without a person, and a record of each firing.
--
-- Applied by the migration step, never by the app at boot. Forward-only.

CREATE TABLE triggers (
  id             uuid PRIMARY KEY,
  target_kind    text NOT NULL DEFAULT 'agent',
  -- No foreign key: the target is an agent today and may be a workflow later.
  target_id      uuid NOT NULL,
  kind           text NOT NULL,
  config         jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- A {{ path }} template for the run input; NULL uses the kind's default.
  input_template text,
  write_policy   text NOT NULL,
  enabled        boolean NOT NULL DEFAULT true,
  -- The webhook secret, sealed under the platform key. Never returned by the API.
  secret_enc     bytea,
  revision       integer NOT NULL DEFAULT 1,
  created_by     text NOT NULL,
  updated_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT triggers_target_kind_valid CHECK (target_kind IN ('agent', 'workflow')),
  CONSTRAINT triggers_kind_valid CHECK (kind IN ('schedule', 'webhook', 'event', 'run_completed')),
  CONSTRAINT triggers_write_policy_valid CHECK (write_policy IN ('as_granted', 'always_ask')),
  CONSTRAINT triggers_revision_positive CHECK (revision >= 1),
  CONSTRAINT triggers_secret_only_for_webhook CHECK ((kind = 'webhook') = (secret_enc IS NOT NULL))
);

CREATE INDEX triggers_kind_enabled_idx ON triggers (kind, enabled);
CREATE INDEX triggers_target_idx ON triggers (target_id);

-- One row per (trigger, key). A firing that started a run holds its key; a
-- dropped one is overwritten when the same key arrives again.
CREATE TABLE trigger_firings (
  trigger_id uuid NOT NULL REFERENCES triggers (id) ON DELETE CASCADE,
  dedupe_key text NOT NULL,
  run_id     uuid REFERENCES runs (id) ON DELETE SET NULL,
  outcome    text NOT NULL,
  detail     text NOT NULL DEFAULT '',
  fired_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (trigger_id, dedupe_key),
  CONSTRAINT trigger_firings_outcome_valid CHECK (outcome IN
    ('started', 'rate_limited', 'loop_blocked', 'skipped'))
);

CREATE INDEX trigger_firings_trigger_fired_idx ON trigger_firings (trigger_id, fired_at DESC);
-- Finds the firings of a deleted run, to clear their run_id.
CREATE INDEX trigger_firings_run_idx ON trigger_firings (run_id) WHERE run_id IS NOT NULL;

-- A run started because another run finished points at that run. This is a
-- chain, not a parent and child: parent_run_id and depth stay for agent-as-tool.
-- A chained run outlives its source: deleting the source (retention) clears the
-- link and keeps chain_depth.
ALTER TABLE runs ADD COLUMN source_run_id uuid REFERENCES runs (id) ON DELETE SET NULL;
ALTER TABLE runs ADD COLUMN chain_depth integer NOT NULL DEFAULT 0;
ALTER TABLE runs ADD CONSTRAINT runs_chain_depth_nonnegative CHECK (chain_depth >= 0);

-- Runs are deleted from here on (the firer drops a run it could not queue; retention
-- later), and each delete checks the runs that point at it: 0003 left these to now.
-- Finds the runs chained to a deleted run, to clear their source_run_id.
CREATE INDEX runs_source_run_idx ON runs (source_run_id) WHERE source_run_id IS NOT NULL;
-- Finds a child run that still names a deleted run as its parent.
CREATE INDEX runs_parent_run_idx ON runs (parent_run_id) WHERE parent_run_id IS NOT NULL;
