-- 0006_approvals.sql: a person's decision on a tool call an agent may not make alone.
--
-- Applied by the migration step, never by the app at boot. Forward-only.

CREATE TABLE approvals (
  id           uuid PRIMARY KEY,
  run_id       uuid NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  tool_call_id uuid NOT NULL UNIQUE REFERENCES tool_calls (id) ON DELETE CASCADE,
  -- What the person is asked, in a line: the tool and its input, shortened.
  summary      text NOT NULL,
  -- The input approving it allows to run (see hashToolInput).
  input_hash   text NOT NULL,
  status       text NOT NULL DEFAULT 'pending',
  requested_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  decided_by   text,
  decided_at   timestamptz,
  reason       text,
  CONSTRAINT approvals_status_valid CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  CONSTRAINT approvals_settled_when_decided CHECK ((status = 'pending') = (decided_at IS NULL))
);

CREATE INDEX approvals_status_requested_idx ON approvals (status, requested_at);
-- The sweep reads overdue approvals; a decision reads a run's still-pending ones.
CREATE INDEX approvals_pending_expiry_idx ON approvals (expires_at) WHERE status = 'pending';
CREATE INDEX approvals_run_idx ON approvals (run_id);

ALTER TABLE tool_calls
  ADD CONSTRAINT tool_calls_approval_fk FOREIGN KEY (approval_id) REFERENCES approvals (id) ON DELETE SET NULL;
