# Agents Approvals and Graph Edits Implementation Plan (Milestone 3a)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A tool granted Ask pauses the run until a person approves or denies it from the transcript or from Activity, and an agent can edit the knowledge graph through four tools, each edit recorded as the agent's own claim, which a person's edit always overrides.

**Architecture:** A call that must ask writes its `tool_calls` row as `pending` with an `approvals` row (migration `0006`) and parks the run at `waiting_approval`; a decision through `POST /api/approvals/:id/decision` re-queues the run once its step has no undecided approval, and the loop then runs approved calls (only with the input that was approved) and hands denied and expired ones back to the model. Graph write tools are runner tools that call the existing manual-edit routes over HTTP with a run token (an HMAC over the run id under a subkey of the platform key); the API turns that token into an agent principal, and the edit services write the claim under `agent:<agentId>`, ranked just after `manual`.

**Tech Stack:** TypeScript, Postgres through `pg` with plain SQL, BullMQ 5, Neo4j (claims), Node `crypto` (HKDF, HMAC, SHA-256), Fastify 5, Zod 4, Next.js 16, React 19, `@tanstack/react-query` 5, `@ship-it-ui/ui` and `@ship-it-ui/shipit`, Vitest 4.

**Spec:** `docs/superpowers/specs/2026-10-01-ai-agents-and-workflows-design.md` (§Run lifecycle, §Tool gateway "Deciding a call" and "Approvals", §Tool sources "Graph, write", §Data model `approvals`, §API, §Config `ai.approvals`, §Secrets `run-token`, §Web UI, §Safety; Milestone 3 in §Milestones). Milestone 3 is split into three plans; this is the first. 3b (connections and external MCP) and 3c (the GitHub actions App) follow.

**Base.** `4051124` on `main` (written at `9f7907a`; #166 has merged into the branch since, and touches only files Tasks 9 and 10 read: the sidebar no longer marks Activity "Soon"); branch `agents-approvals`. The next free migration number is `0006`.

## Decisions this plan makes that the spec leaves open

The spec's own choices this plan builds on, never confirmed by the owner (from its "To confirm in review"): an agent's claims are ranked just below `manual`; deletes are never unattended; approvals are decided by admins and the agent's creator. Tasks refer to the plan's own decisions as D1 to D14.

- **D1. One approval per call.** `approvals` has one row per `tool_calls` row that asks (`tool_call_id` unique). `tool_calls.approval_id` points back at it.
- **D2. What an approval binds to.** `input_hash` is the SHA-256 (hex) of the call's parsed input as canonical JSON (object keys sorted, recursively). The loop hashes the input again before it runs an approved call, and fails the call instead of running it if the hashes differ.
- **D3. Who decides.** A principal holding `approvals:decide` (admins hold `*`), or the creator of the run's agent. Starting the run does not by itself let a person decide. `GET /api/approvals` lists only approvals the caller may decide.
- **D4. When a run resumes.** Only when no approval of the run is still pending, so a step with several calls that ask waits for every decision. A denial may carry a reason of at most 500 characters, which the model receives.
- **D5. Expiry.** `ai.approvals.ttlHours` (default 24). The runner's housekeeping sweep expires overdue approvals. Cancelling a run expires its pending approvals in the same transaction.
- **D6. A decision while the run queue is down** is still recorded; the run is `queued`, and housekeeping already re-queues runs left queued for a minute.
- **D7. Run tokens.** `shipit_run_<runId>.<mac>`, where `mac` is the base64url HMAC-SHA256 of the run id under the subkey HKDF-SHA256(root key, empty salt, info `run-token`, 32 bytes). A token is valid only while its run is `running`. It is checked before the sign-in-off shortcut, so an agent's edit is the agent's in local development too.
- **D8. The agent principal.** `{ id: 'agent:<agentId>', email: '', displayName: 'agent:<agentId>', provider: 'agent', role: 'member', capabilities: ['graph:read', 'graph:write'], runId }`. The manual-write rate limit treats it like a personal token: 20 a minute, keyed by agent.
- **D9. The agent claim source.** `agent:<agentId>`, reliability 0.9, independence group `agent`, no decay, priority right after `manual`. Under manual-override-first resolution it beats connectors and loses to `verified` and `manual` (the spec's "an agent's wins over connectors"). A merge of two entities carries agent claims to the survivor as it does manual ones. Verification stays human-only.
- **D10. An agent edits only its own.** It reverts only claims under its own source and removes only relations it added (`_manual_actor = 'agent:<agentId>'`). People keep their current rules.
- **D11. Audit.** An agent's `GraphEditEvent` has `actor` = `agent:<agentId>` and a new `run_id`. Event kinds are unchanged.
- **D12. Write tools stay inside the agent platform.** The four tools are defined in `@shipit-ai/agents`, not in the MCP tool metadata, so external MCP clients never get them. `GET /api/tools` lists them beside the read tools.
- **D13. When write tools are offered.** Only when the runner has the platform key and `ai.runner.apiUrl`. Without either, they are not in the runner's catalog and the runner logs why at start.
- **D14. A decision's answer** is `200` with the approval; the run's progress shows on the run itself.

## Global Constraints

- **Run commands from the repo root.** Build once: `SHIPIT_API_URL=http://localhost:3001 SHIPIT_WEB_ORIGIN=http://localhost:3000 pnpm build`.
- **Verify before each commit:** `pnpm typecheck && pnpm test && pnpm lint && pnpm format:check`. Run `npx prettier --write <files>` on what you touch.
- **Integration suites** are named `*.integration.test.ts`, skip when their URL is unset, and run serially. Postgres and Redis suites: `DATABASE_TEST_URL=postgres://shipit:shipit-dev@localhost:5432/shipit REDIS_TEST_URL=redis://localhost:6379/15`. **Never set `NEO4J_TEST_URI` to the local dev graph**: the Neo4j suites write to it. They run in CI; locally, the services' unit tests (with their in-memory stand-ins) are the gate.
- **Never commit `packages/web-ui/next-env.d.ts`**; restore it after a build or test run.
- **Commits:** plain messages, no `Co-Authored-By` or other AI trailer. A pull request needs the owner's say.
- **The repository is public.** No commit, comment or doc describes a weakness or how to abuse one.
- **Migrations are forward-only** and are applied by the migration step, never at boot. `EXPECTED_SCHEMA_VERSION` is bumped in the change that adds the file.
- **`SHIPIT_AGENT_PLATFORM_KEY`** is read straight from `process.env`, never from the secrets registry.
- **No process exits because an agent prerequisite is missing.** A route answers `503 AI_UNAVAILABLE` with the failing checks.
- **A secret never appears** in a log line, a run message or an API answer. A run token is a secret.
- **House style for routes:** manual body guards, `{ error: { code, message } }`.
- **Web UI tests:** replace the Radix `Select` with a native `<select>` through `vi.mock('@ship-it-ui/ui', …)`; run `axe` on the render `container`. No new UI dependency.
- **Exact values:**
  - `ai.approvals.ttlHours` 24; deny reason at most 500 characters; approval summary at most 300 characters.
  - Capability `approvals:decide`; the agent principal's capabilities `graph:read`, `graph:write`.
  - Run token prefix `shipit_run_`; HKDF info `run-token`.
  - Agent claim source `agent:<agentId>`, reliability 0.9, group `agent`, `decays: false`.
  - A graph write tool's HTTP call times out after 15 seconds.

## Review Focus

Conditions the spec implies that a person will hit. Each is pinned by a test in the task that owns the code.

1. **Two people decide the same approval at once.** One decision stands; the other gets `409 APPROVAL_NOT_PENDING`. → Task 2 (`lets only one of two simultaneous decisions stand`).
2. **A decision on an approval that expired, or whose run was cancelled.** `409`, and nothing runs. → Task 2 (`refuses a decision on an approval that expired or whose run was cancelled`).
3. **The runner stops while an approved write runs.** The write is reported as outcome unknown, never run twice. → Task 3 (`does not run an approved write twice after a crash`).
4. **A run token used after its run ended, or changed.** `401`. → Task 6 (`refuses a run token once the run has ended`, `refuses a token changed anywhere`).
5. **A step with two calls that ask, one approved and one denied.** The run waits for both; the approved one runs, the denied one returns the denial, and the results come back in call order. → Task 3 (`waits for every approval of a step before resuming`).

## File Structure

| File                                                     | Responsibility                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------ |
| `db/migrations/0006_approvals.sql`                       | `approvals`, and the link from `tool_calls`.                       |
| `packages/agents/src/tool-input-hash.ts`                 | `hashToolInput`: canonical JSON, SHA-256.                          |
| `packages/agents/src/approval-store.ts`                  | SQL for approvals: open, decide, expire, list.                     |
| `packages/agents/src/platform-key.ts`                    | Reading the platform key, shared by the secret box and run tokens. |
| `packages/agents/src/run-token.ts`                       | Minting and checking run tokens.                                   |
| `packages/agents/src/graph-write-tools.ts`               | The four write tools' descriptors and input schemas.               |
| `packages/agent-runner/src/tools/graph-write-tools.ts`   | Their executors: HTTP calls to the API as the agent.               |
| `packages/api-server/src/routes/approvals.ts`            | `GET /api/approvals`, `POST /api/approvals/:id/decision`.          |
| `packages/web-ui/src/components/ai/approval-actions.tsx` | Approve and Deny, with a reason, for one call.                     |
| `packages/web-ui/src/components/ai/approvals-list.tsx`   | The Activity Approvals tab.                                        |
| `packages/web-ui/src/components/ai/activity-view.tsx`    | Activity's header and its two tabs.                                |

Changed: `packages/agents/src/{run-store,secret-box,tools,schema-version,index}.ts`, `packages/shared/src/config/{schema,source-reliability}.ts`, `packages/shared/src/auth/request-context.ts`, `packages/agent-runner/src/{main.ts,loop/agent-loop.ts,process/housekeeping.ts,tools/runner-tool.ts,tools/graph-tools.ts}`, `packages/api-server/src/{index,server}.ts`, `packages/api-server/src/middleware/require-auth.ts`, `packages/api-server/src/routes/{claims,tools}.ts`, `packages/api-server/src/services/{manual-edit-service,relation-edit-service,reconciliation-service,ai/ai-status-service}.ts`, the web UI's `lib/agents-api.ts`, `lib/hooks/use-agents.ts`, `components/ai/{run-transcript,agent-chat,run-view,runs-list,grants-matrix}.tsx`, `components/claims/claim-list.tsx`, `components/layout/sidebar.tsx`, `app/(app)/ai/activity/page.tsx`, `shipit.config.yaml`, `docker/docker-compose.yml`, docs.

---

### Task 1: Schema `0006`, the input hash and the tool-call link

**Files:**

- Create: `db/migrations/0006_approvals.sql`, `packages/agents/src/tool-input-hash.ts`
- Modify: `packages/agents/src/schema-version.ts`, `packages/agents/src/run-store.ts`, `packages/agents/src/index.ts`
- Test: `packages/agents/src/__tests__/tool-input-hash.test.ts`, `packages/agents/src/__tests__/run-store.integration.test.ts`, `packages/agents/src/__tests__/migrate.integration.test.ts`

**Interfaces:**

- Produces:

```ts
// tool-input-hash.ts
/** SHA-256 hex of `input` as canonical JSON: object keys sorted at every level. */
export function hashToolInput(input: unknown): string;

// run-store.ts
interface ToolCallRecord {
  /* …existing */ inputHash: string | null;
  approvalId: string | null;
}
interface StartToolCallInput {
  /* …existing */ inputHash?: string | null;
}
```

- [ ] **Step 1: Write the migration**

```sql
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
```

Set `EXPECTED_SCHEMA_VERSION = '0006'`.

- [ ] **Step 2: Write the failing tests**

```ts
// tool-input-hash.test.ts
it('hashes the same input the same way whatever the key order', () => {
  expect(hashToolInput({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: 'v' } })).toBe(
    hashToolInput({ a: { c: 'v', d: [1, { x: 1, y: 2 }] }, b: 1 }),
  );
});
it('hashes a different input differently', …);     // value change, array order change, extra key
it('is 64 hex characters', …);

// run-store.integration.test.ts
it('keeps a pending call unfinished', …);           // startToolCall status 'pending' → finishedAt null
it('stores the input hash of a call', …);           // inputHash round-trips; null when not given
// migrate.integration.test.ts
it('refuses an approval that is decided but has no decision time', …); // approvals_settled_when_decided
```

- [ ] **Step 3: Run them to see them fail.** Run: `pnpm --filter @shipit-ai/agents exec vitest run src/__tests__/tool-input-hash.test.ts` and the two integration files with the env vars. Expected: FAIL (module not found; `inputHash` undefined; the insert succeeds).
- [ ] **Step 4: Implement.** `startToolCall` writes `input_hash`, and sets `finished_at` to `NULL` for `pending` and `executing` alike. `toToolCall` maps the two new columns.
- [ ] **Step 5: Run again**, then the package's whole integration suite. Expected: PASS.
- [ ] **Step 6: Commit**

```bash
git add db/migrations/0006_approvals.sql packages/agents/src
git commit -m "agents: approvals schema (0006), the tool input hash and the tool-call link"
```

---

### Task 2: The approval store

**Files:**

- Create: `packages/agents/src/approval-store.ts`
- Modify: `packages/agents/src/run-store.ts` (`waitForApproval`, `requestCancel`), `packages/agents/src/index.ts`
- Test: `packages/agents/src/__tests__/approval-store.integration.test.ts`, `packages/agents/src/__tests__/run-store.integration.test.ts`

**Interfaces:**

- Consumes: `hashToolInput`, `StartToolCallInput.inputHash` (Task 1).
- Produces:

```ts
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';
export interface ApprovalRecord {
  id: string;
  runId: string;
  toolCallId: string;
  summary: string;
  inputHash: string;
  status: ApprovalStatus;
  requestedAt: string;
  expiresAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
}
/** An approval with what a person needs to decide it. */
export interface ApprovalView extends ApprovalRecord {
  agentId: string;
  agentName: string;
  agentCreatedBy: string;
  toolId: string;
  service: string | null;
  effect: ToolEffect | null;
  input: unknown;
}
export class ApprovalNotFoundError extends Error {
  readonly code = 'NOT_FOUND';
}
export class ApprovalNotPendingError extends Error {
  readonly code = 'APPROVAL_NOT_PENDING';
  readonly status: ApprovalStatus;
}

export class ApprovalStore {
  constructor(db: Db);
  /** The call's `pending` row and its approval, in one transaction, only for the worker holding the run's lease. */
  open(
    call: StartToolCallInput & { inputHash: string },
    approval: { summary: string; ttlHours: number },
    owner: string,
  ): Promise<{ call: ToolCallRecord; approval: ApprovalRecord }>;
  get(id: string): Promise<ApprovalView | null>;
  forRun(runId: string): Promise<ApprovalRecord[]>;
  /** Newest first. `createdBy` limits the list to approvals on agents that person created. */
  list(opts?: {
    status?: ApprovalStatus;
    createdBy?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: ApprovalView[]; total: number }>;
  decide(
    id: string,
    d: { decision: 'approve' | 'deny'; actor: string; reason?: string | null },
  ): Promise<{ approval: ApprovalView; resumed: boolean }>;
  /** Expires overdue approvals; returns the ids of the runs this moved back to `queued`. */
  expireDue(): Promise<string[]>;
}

// run-store.ts
class RunStore {
  /** Parks a run until its approvals are decided, or cancels it if a cancel arrived meanwhile. Same contract as waitForInput. */
  waitForApproval(id: string, owner?: string): Promise<RunRecord | null>;
}
```

Rules the tests pin:

- `open` uses `startToolCall`'s lease check; refused, it throws `RunLeaseLostError` and writes nothing. `expires_at` is now plus `ttlHours`. It sets `tool_calls.approval_id`.
- `decide`, in one transaction: read the approval's run id, lock the run, then the approval (`FOR UPDATE`), the order every writer of approvals takes (changed while building: this line first said approval, then run). Not found: `ApprovalNotFoundError`. Not `pending`, or past `expires_at`: `ApprovalNotPendingError` (status `expired` when overdue). Approve: `status = 'approved'`, `decided_by`, `decided_at`; the call stays `pending` for the loop to run. Deny: `status = 'denied'` with `reason`; the call is finished `denied` with `error: { code: 'APPROVAL_DENIED', message }`, where `message` is `A person denied this call.` followed by ` Reason: <reason>` when there is one. Then, if the run is `waiting_approval` and none of its approvals is still `pending`, it becomes `queued` and `resumed` is true.
- `expireDue` takes overdue `pending` approvals with `FOR UPDATE SKIP LOCKED`, marks them `expired` (`decided_at = now()`), finishes their calls `expired` with `error: { code: 'APPROVAL_EXPIRED', message: 'No one decided on this call in time.' }`, and moves each affected `waiting_approval` run with nothing left pending to `queued`.
- `requestCancel` also expires the run's `pending` approvals and their calls, in its transaction, with the same `APPROVAL_EXPIRED` error.

- [ ] **Step 1: Write the failing tests**

```ts
it('records a pending call and its approval together', …);
it('refuses to open an approval without the run’s lease', …);    // nothing written
it('resumes the run once every approval of the step is decided', async () => {
  // two calls open; decide the first → resumed false, run still waiting_approval;
  // decide the second → resumed true, run queued
});
it('gives the model a denial with its reason', …);                // call denied; error.message includes the reason
it('lets only one of two simultaneous decisions stand', async () => {
  const results = await Promise.allSettled([store.decide(id, approve), store.decide(id, deny)]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')!.reason).toBeInstanceOf(ApprovalNotPendingError);
});
it('refuses a decision on an approval that expired or whose run was cancelled', …);
it('expires overdue approvals and resumes their runs', …);         // expires_at moved into the past with SQL
it('expires a cancelled run’s pending approvals', …);              // requestCancel → approval expired, call expired
it('lists approvals newest first, and only those on agents a person created when asked', …);
// run-store.integration.test.ts
it('parks a run to wait for approval, or cancels it if asked meanwhile', …);
```

- [ ] **Step 2: Run them to see them fail.** Run: the two files with `DATABASE_TEST_URL`, `--no-file-parallelism`. Expected: FAIL (module not found; `waitForApproval is not a function`).
- [ ] **Step 3: Implement** as specified.
- [ ] **Step 4: Run again**, then the package's whole integration suite. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add packages/agents/src
git commit -m "agents: approval store: open, decide, expire, list"
```

---

### Task 3: The loop asks

**Files:**

- Modify: `packages/shared/src/config/schema.ts` (`ai.approvals`), `packages/agent-runner/src/loop/agent-loop.ts`, `packages/agent-runner/src/process/housekeeping.ts`, `packages/agent-runner/src/main.ts`
- Test: `packages/agent-runner/src/__tests__/agent-loop.integration.test.ts`, `packages/agent-runner/src/__tests__/housekeeping.test.ts` (create if absent), `packages/shared/src/__tests__/` (the config schema's test file)

**Interfaces:**

- Consumes: `ApprovalStore.open`, `forRun`, `expireDue`; `RunStore.waitForApproval`; `hashToolInput`.
- Produces:

```ts
// shared: AiConfig gains
approvals: {
  ttlHours: number;
} // positive integer, default 24

// agent-loop.ts
interface AgentLoopOptions {
  // …existing
  approvals: Pick<ApprovalStore, 'open' | 'forRun'>;
  approvalTtlHours: number;
}
// housekeeping.ts
interface HousekeepingOptions {
  // …existing
  approvals: Pick<ApprovalStore, 'expireDue'>;
}
```

What changes in the loop:

- `offerTools` offers tools whose policy is `allow` or `ask`. The warning about approvals not being available, and the test that pins it, are removed. A model without tool support gets neither.
- `settleCalls` records `decision: 'ask'` for a tool whose resolved policy is `ask`, `'allow'` otherwise, and returns `{ results, waiting }`. For a call that must ask:
  - No row yet: parse the input (invalid input fails the call as today), then `approvals.open({ …base, status: 'pending', inputHash: hashToolInput(parsed) }, { summary, ttlHours }, holder)`. `waiting` becomes true. The summary is `<tool id> <JSON input>`, cut to 300 characters with `…`.
  - A `pending` row whose approval is `approved`: hash the parsed input again; equal, run it through `execute` as today (reads in parallel, writes one at a time); different, finish the call `failed` with `{ code: 'APPROVAL_MISMATCH', message: 'The input differs from the one a person approved.' }`.
  - A `pending` row whose approval is still `pending`: `waiting` becomes true.
  - Denied and expired calls are already finished by the store; the existing reuse of a settled row hands them back.
- `drive`: when `waiting`, `runs.waitForApproval(run.id, holder)` instead of appending the tool results; publish `waiting_approval` (or `cancelled`), and return `'waiting'` (or `'finished'`). On resume the last message is still the assistant's, so `settleCalls` runs again and the results are appended together, in call order.
- Housekeeping's sweep gains a step after `closeIdleChats`: for each id from `approvals.expireDue()`, `queue.enqueue(id)` and publish `{ runId: id, status: 'queued' }`.

- [ ] **Step 1: Write the failing tests** (the scripted model client the suite already uses)

```ts
it('offers a tool granted ask, and waits for a person before running it', async () => {
  // grant ask on graph read; model calls it → run waiting_approval, call pending, approval pending, tool not run
});
it('runs an approved call with the input that was approved', …);
it('tells the model a call was denied, with the reason', …);
it('tells the model a call expired', …);
it('waits for every approval of a step before resuming', async () => {
  // two ask calls in one step; approve one, deny the other; one more process():
  // results appended once, in call order: [tool output, APPROVAL_DENIED error]
});
it('runs no call whose input differs from the one approved', …); // approval.input_hash changed with SQL → failed APPROVAL_MISMATCH, tool not run
it('does not run an approved write twice after a crash', …);     // approved write left 'executing' → outcome_unknown on the next process()
it('cancels instead of parking when a cancel arrived meanwhile', …);
// housekeeping.test.ts
it('re-queues the runs whose approvals expired', …);
// shared
it('defaults ai.approvals.ttlHours to 24 and refuses zero', …);
```

- [ ] **Step 2: Run them to see them fail.** Run: `DATABASE_TEST_URL=… REDIS_TEST_URL=… pnpm --filter @shipit-ai/agent-runner run test:integration` and the unit files. Expected: FAIL on the new cases.
- [ ] **Step 3: Implement**, and wire `ApprovalStore` and `ai.approvals.ttlHours` in `main.ts`.
- [ ] **Step 4: Run again**, the integration suite three times in a row. Expected: PASS each time.
- [ ] **Step 5: Commit**

```bash
git add packages/shared packages/agent-runner
git commit -m "agent-runner: a call that must ask waits for a person's decision"
```

---

### Task 4: The approvals API

**Files:**

- Create: `packages/api-server/src/routes/approvals.ts`
- Modify: `packages/api-server/src/server.ts` (option, decoration, `register(approvalsRoutes, { prefix: '/api/approvals' })`), `packages/api-server/src/index.ts`
- Test: `packages/api-server/src/__tests__/routes/approvals.integration.test.ts`

**Interfaces:**

- Consumes: `ApprovalStore` (Task 2), the run queue (`server.runQueue`).
- Produces:

| Route                                       | Answer                                                                                                                                                                                                                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/approvals?status=&limit=&offset=` | `{ items: ApprovalView[], total }`. `status` defaults to `pending`. Needs `agents:read`. A caller without `approvals:decide` sees only approvals on agents they created.                                                                                                                          |
| `POST /api/approvals/:id/decision`          | Body `{ decision: 'approve' \| 'deny', reason?: string }`. `200 { approval }`. `403 FORBIDDEN` unless the caller holds `approvals:decide` or created the agent. `404 NOT_FOUND`. `409 APPROVAL_NOT_PENDING` with `status`. `400 VALIDATION_ERROR` for a bad body or a reason over 500 characters. |

When `decide` resumes the run, the route enqueues it; an enqueue failure is logged and the answer is still `200` (D6). The routes need what the definition routes need (`definitionsAvailable`), not a live runner.

- [ ] **Step 1: Write the failing tests** (the harness of `runs.integration.test.ts`)

```ts
it('lists the pending approvals an admin can decide', …);
it('lists only approvals on agents a member created', …);
it('approves, resumes the run and queues it', …);        // queue.enqueued contains the run id
it('denies with a reason', …);
it('refuses a person who is neither an admin nor the agent’s author', …); // 403, nothing changed
it('answers 409 for an approval already decided', …);
it('refuses a reason over 500 characters', …);
it('still records a decision when the run queue is down', …); // 200; run queued; nothing enqueued
it('answers 503 when agent definitions are unavailable', …);
```

- [ ] **Step 2: Run them to see them fail.** Expected: FAIL, 404 on every route.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run again**, then `pnpm --filter @shipit-ai/api-server test`. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add packages/api-server
git commit -m "api-server: approvals API: list and decide"
```

---

### Task 5: Agent claims

**Files:**

- Modify: `packages/shared/src/config/source-reliability.ts`, `packages/api-server/src/services/manual-edit-service.ts`, `packages/api-server/src/services/relation-edit-service.ts`, `packages/api-server/src/services/reconciliation-service.ts`, `packages/api-server/src/routes/claims.ts`
- Test: `packages/shared/src/__tests__/manual-override.test.ts`, `packages/api-server/src/__tests__/services/manual-edit-service.test.ts`, `relation-edit-service.test.ts`, `reconciliation-service.test.ts`, and the Neo4j suites `manual-edit.integration.test.ts`, `relation-edit.integration.test.ts` (CI)

**Interfaces:**

- Produces:

```ts
// source-reliability.ts
SOURCE_RELIABILITY.agent = {
  reliability: 0.9,
  independence_group: 'agent',
  derivesFrom: [],
  decays: false,
};
SOURCE_PRIORITY_ORDER = ['verified', 'manual', 'agent', 'backstage' /* …unchanged */];
// pickManualOverride also considers `agent:` claims; sourceRank still puts verified and manual first.

// manual-edit-service.ts
interface SetManualClaimInput {
  /* …existing */ source: string;
  runId?: string | null;
}
interface RevertManualClaimInput {
  /* …existing */ source: string;
} // the caller's own source; targetActor (admin) still builds manual:<targetActor>
// relation-edit-service.ts
interface AddRelationInput {
  /* …existing */ source: string;
  runId?: string | null;
}
interface DeleteRelationInput {
  /* …existing */ ownedBy?: string;
} // set: only an edge whose _manual_actor equals it

// claims.ts
/** Who is editing: a person (`manual:<email>`) or an agent (`agent:<agentId>`, own edges only). */
function editorOf(request: FastifyRequest): {
  actor: string;
  source: string;
  runId: string | null;
  ownEdgesOnly: boolean;
};
```

Rules the tests pin:

- The services write the `source` they are given instead of building `manual:<actor>`. A relation stores `_source = source` and `_manual_actor = actor`. The audit event's `actor` is `actor`, and `run_id` is set when there is one.
- For a person, `editorOf` gives `actor = email`, `source = manual:<email>`, `ownEdgesOnly = false`. For an agent principal (`provider: 'agent'`, Task 6), `actor = source = agent:<agentId>`, `runId` from the principal, `ownEdgesOnly = true`.
- The manual-write rate limit uses the 20-a-minute budget for `provider: 'agent'` too.
- The reconciliation merge carries `agent:` claims to the survivor as it does `manual:` and `verified:` ones (its helper becomes `isOverrideClaim`).

- [ ] **Step 1: Write the failing tests**

```ts
// manual-override.test.ts
it('ranks an agent claim after manual and before every connector', …);
it('lets a manual claim beat an agent claim, and an agent claim beat a connector', …);
// manual-edit-service.test.ts
it('writes an agent’s claim under its own source and records its run in the audit', …);
it('reverts only the agent’s own claim', …);           // a person's manual claim on the same property stays
// relation-edit-service.test.ts
it('removes only relations the agent added', …);       // a person's manual edge is not touched; 204-equivalent false
it('marks a relation the agent added with its source', …);
// reconciliation-service.test.ts
it('carries an agent claim to the surviving entity on a merge', …);
```

- [ ] **Step 2: Run them to see them fail.** Run: `pnpm --filter @shipit-ai/shared test` and the api-server unit files. Expected: FAIL on the new cases.
- [ ] **Step 3: Implement.** Update the existing callers (routes and tests) for the new `source` field.
- [ ] **Step 4: Run again**, then both packages' unit suites. Expected: PASS. The Neo4j suites run in CI.
- [ ] **Step 5: Commit**

```bash
git add packages/shared packages/api-server
git commit -m "claims: an agent's edits are its own claims, ranked just after a person's"
```

---

### Task 6: Run tokens

**Files:**

- Create: `packages/agents/src/platform-key.ts`, `packages/agents/src/run-token.ts`
- Modify: `packages/agents/src/secret-box.ts` (use `parsePlatformKey`), `packages/agents/src/index.ts`, `packages/shared/src/auth/request-context.ts`, `packages/api-server/src/middleware/require-auth.ts`, `packages/api-server/src/server.ts`, `packages/api-server/src/index.ts`, `packages/api-server/src/services/ai/ai-status-service.ts`
- Test: `packages/agents/src/__tests__/run-token.test.ts`, `packages/agents/src/__tests__/secret-box.test.ts`, `packages/api-server/src/__tests__/middleware/require-auth.test.ts`, `packages/api-server/src/__tests__/routes/run-token.integration.test.ts`

**Interfaces:**

- Produces:

```ts
// platform-key.ts
/** The 32-byte root key, or null when unset or not canonical base64 of 32 bytes (padded or not). */
export function parsePlatformKey(value: string | undefined): Buffer | null;

// run-token.ts
export const RUN_TOKEN_PREFIX = 'shipit_run_';
export class RunTokens {
  static fromBase64Key(key: string | undefined): RunTokens | null;
  mint(runId: string): string;
  /** The run id, or null for anything that is not a token this key minted. Constant-time. */
  verify(token: string): string | null;
}

// request-context.ts
type AuthProvider = 'oidc' | 'github' | 'dev-fallback' | 'mcp-token' | 'setup' | 'agent';
interface AuthPrincipal { /* …existing */ runId?: string } // set for provider 'agent'

// server.ts options and decorations
runTokens?: RunTokens | null;
```

`require-auth`: after setup mode and before the sign-in-off shortcut (D7), a bearer that starts with `shipit_run_` is verified with `server.runTokens`, then the run is loaded from `server.runStore`; it must be `running`. Then the principal of D8. Anything else is `401 TOKEN_INVALID`, the same answer for a bad mac, an unknown run and a run that is not running. A personal token keeps its current path. The token is never logged.

The `key` check's failing detail becomes `SHIPIT_AGENT_PLATFORM_KEY is not set, or is not 32 bytes of base64. Webhook triggers and graph edits by agents need it.`

- [ ] **Step 1: Write the failing tests**

```ts
// run-token.test.ts
it('mints a token that verifies to its run', …);
it('refuses a token changed anywhere', …);              // every character position flipped in turn
it('refuses a token minted under another key', …);
it('refuses anything without the prefix', …);
// require-auth.test.ts / run-token.integration.test.ts
it('turns a run token into the agent’s principal while the run is running', …);
it('refuses a run token once the run has ended', …);
it('honours a run token with sign-in off', …);           // principal is the agent, not the dev user
it('keeps personal tokens working', …);
```

- [ ] **Step 2: Run them to see them fail.** Expected: FAIL (modules not found; the bearer is treated as a personal token).
- [ ] **Step 3: Implement**; the secret box reads its key through `parsePlatformKey` (its tests stay green).
- [ ] **Step 4: Run again**, then the agents and api-server suites. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add packages/agents packages/shared packages/api-server
git commit -m "api-server: run tokens: the runner calls the API as the agent"
```

---

### Task 7: Graph write tools

**Files:**

- Create: `packages/agents/src/graph-write-tools.ts`, `packages/agent-runner/src/tools/graph-write-tools.ts`
- Modify: `packages/agent-runner/src/tools/runner-tool.ts`, `packages/agent-runner/src/tools/graph-tools.ts`, `packages/agent-runner/src/loop/agent-loop.ts`, `packages/agent-runner/src/main.ts`, `packages/shared/src/config/schema.ts` (`ai.runner.apiUrl`), `packages/api-server/src/routes/tools.ts`, `shipit.config.yaml`, `docker/docker-compose.yml`
- Test: `packages/agents/src/__tests__/graph-write-tools.test.ts`, `packages/agent-runner/src/__tests__/graph-write-tools.test.ts`, `packages/api-server/src/__tests__/routes/tools.test.ts`

**Interfaces:**

- Consumes: `RunTokens.mint` (Task 6); the claims routes as changed in Task 5.
- Produces:

```ts
// agents: graph-write-tools.ts
export const GRAPH_WRITE_TOOLS: ReadonlyArray<ToolDescriptor & { schema: z.ZodObject }>;
// ids and effects: graph.set_property write, graph.revert_property write,
//                  graph.add_relation write, graph.remove_relation delete

// runner-tool.ts
export interface ToolContext {
  runId: string;
  agentId: string;
  signal: AbortSignal;
}
interface RunnerTool {
  /* …existing */ execute(input: Record<string, unknown>, context: ToolContext): Promise<unknown>;
}

// runner: graph-write-tools.ts
export function graphWriteTools(opts: {
  apiUrl: string;
  tokens: RunTokens;
  fetch?: typeof fetch;
  timeoutMs?: number; // 15_000
}): RunnerTool[];

// shared: AiConfig['runner'] gains apiUrl: string (default '')
```

Input schemas (strict objects):

- `graph.set_property`: `entityId` (1–500), `propertyKey` (1–200), `value` (string, 1–10,000), `evidence` (string up to 2,000, optional).
- `graph.revert_property`: `entityId`, `propertyKey`.
- `graph.add_relation`: `from`, `to` (1–500), `type` (1–200), `properties` (record of string, number or boolean, optional).
- `graph.remove_relation`: `from`, `to`, `type`.

Each executor sends `Authorization: Bearer <tokens.mint(context.runId)>` to `${apiUrl}`:

| Tool                    | Request                                                                            |
| ----------------------- | ---------------------------------------------------------------------------------- |
| `graph.set_property`    | `POST /api/claims/<enc(entityId)>/<enc(propertyKey)>/manual` `{ value, evidence }` |
| `graph.revert_property` | `DELETE /api/claims/<enc(entityId)>/<enc(propertyKey)>/manual`                     |
| `graph.add_relation`    | `POST /api/relations` `{ from, to, type, properties }`                             |
| `graph.remove_relation` | `DELETE /api/relations` `{ from, to, type }`                                       |

A `2xx` JSON answer is the tool's output; a `204` is `{ removed: false, message: 'There was nothing of this agent’s to remove.' }`. Any other answer throws `Error(<the API's error.message>)`, which the loop records as the call's failure. The request aborts after 15 seconds or on `context.signal`.

`main.ts` adds `graphWriteTools` to the catalog only when `ai.runner.apiUrl` is set and the platform key parses (D13); otherwise it logs one line naming what is missing. The committed config sets `apiUrl: ${SHIPIT_INTERNAL_API_URL:-}`; compose gives `agent-runner` `SHIPIT_INTERNAL_API_URL: http://api-server:3001` and `SHIPIT_AGENT_PLATFORM_KEY: ${SHIPIT_AGENT_PLATFORM_KEY:-}`. `GET /api/tools` lists the four descriptors after the read tools.

- [ ] **Step 1: Write the failing tests**

```ts
// runner graph-write-tools.test.ts (a recording fetch)
it('sets a property through the API as the agent', …);     // URL-encoded path, POST, bearer is a valid run token for this run, body
it('removes a relation with its identity in the body', …);  // DELETE with JSON body
it('reports the API’s refusal to the model', …);           // 409 CONNECTOR_EDGE → throws with that message
it('treats nothing to remove as done', …);                  // 204
it('gives up after 15 seconds', …);                         // fake timers
// agents graph-write-tools.test.ts
it('refuses a value that is not text', …);
it('refuses an unknown key', …);
// tools.test.ts
it('lists the four graph write tools beside the read tools', …);
// agent-loop.integration.test.ts (the spec's success criterion 5)
it('pauses a write granted allow when the run must ask first', …); // writePolicy always_ask (a webhook's run) → approval, not a call
```

- [ ] **Step 2: Run them to see them fail.** Expected: FAIL (modules not found).
- [ ] **Step 3: Implement.** The loop passes `{ runId, agentId, signal }` to `execute`; the read tools ignore it.
- [ ] **Step 4: Run again**, then the agent-runner integration suite once. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add packages/agents packages/agent-runner packages/shared packages/api-server shipit.config.yaml docker/docker-compose.yml
git commit -m "agent-runner: graph write tools, through the API as the agent"
```

---

### Task 8: Approvals in the transcript

**Files:**

- Create: `packages/web-ui/src/components/ai/approval-actions.tsx`
- Modify: `packages/web-ui/src/lib/agents-api.ts`, `packages/web-ui/src/lib/hooks/use-agents.ts`, `packages/web-ui/src/components/ai/run-transcript.tsx`, `agent-chat.tsx`, `run-view.tsx`
- Test: `approval-actions.test.tsx`, `run-transcript.test.tsx`, `agent-chat.test.tsx`, `run-view.test.tsx`, `src/lib/agents-api.test.ts`

**Interfaces:**

- Consumes: the routes of Task 4.
- Produces:

```ts
// agents-api.ts
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';
export interface Approval {
  /* the server's ApprovalView */
}
interface ToolCall {
  /* …existing */ approvalId: string | null;
}
export const listApprovals: (opts?: {
  status?: ApprovalStatus;
  limit?: number;
  offset?: number;
}) => Promise<Page<Approval>>;
export const decideApproval: (
  id: string,
  decision: 'approve' | 'deny',
  reason?: string,
) => Promise<{ approval: Approval }>;

// use-agents.ts
export function useApprovals(opts?: {
  status?: ApprovalStatus;
  limit?: number;
  offset?: number;
  enabled?: boolean;
});
// useRunTranscript's version argument becomes a string, so a status change refetches the calls.

// approval-actions.tsx
export function ApprovalActions(props: { approvalId: string; onDecided: () => void }): JSX.Element;

// run-transcript.tsx
interface RunTranscriptProps {
  /* …existing */ canDecide?: boolean;
  onDecided?: () => void;
}
```

- A pending call with an approval shows, inside its card, `Approve` and `Deny` when `canDecide`. `Deny` opens a reason field (`Reason (optional)`, at most 500 characters) with `Deny` and `Cancel`. A `409` says `Someone already decided this, or it expired.` and refreshes.
- Without `canDecide`, the card says `Waiting for an admin or the agent’s author to approve.`
- `AgentChat` loads the run's tool calls as the run view does, holds the composer while the run is `waiting_approval`, and keeps Stop visible. Both pass `canDecide` from the current user (`approvals:decide` or the agent's author) and refetch the transcript, the run and the approvals after a decision.
- The run page shows a banner while waiting: `This run is waiting for a person to approve a tool call.`

- [ ] **Step 1: Write the failing tests**

```ts
it('approves a pending call from its card', …);
it('denies with a reason', …);
it('says when someone else already decided', …);        // 409
it('tells a person who cannot decide who can', …);
it('holds the chat while the run waits for approval', …);
it('shows a waiting run’s banner on the run page', …);
it('sends a decision to the API', …);                    // agents-api: POST body, path
it('has no accessibility violations', …);
```

- [ ] **Step 2: Run them to see them fail.** Run: `pnpm --filter @shipit-ai/web-ui exec vitest run <the files>`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run again**, then `pnpm --filter @shipit-ai/web-ui test`. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add packages/web-ui/src
git commit -m "web-ui: approve or deny a tool call from the transcript"
```

---

### Task 9: Activity's Approvals tab, the sidebar count, the grants copy

**Files:**

- Create: `packages/web-ui/src/components/ai/activity-view.tsx`, `approvals-list.tsx`
- Modify: `packages/web-ui/src/app/(app)/ai/activity/page.tsx`, `components/ai/runs-list.tsx` (the table body only; the header moves to `ActivityView`), `components/layout/sidebar.tsx`, `components/ai/grants-matrix.tsx`
- Test: `activity-view.test.tsx`, `approvals-list.test.tsx`, `runs-list.test.tsx`, `sidebar.test.tsx`, `grants-matrix.test.tsx`

**Interfaces:**

- Consumes: `useApprovals`, `ApprovalActions` (Task 8).
- Produces: `export function ActivityView(): JSX.Element; export function ApprovalsList(): JSX.Element;`

- Activity keeps its header and gets tabs `Runs` and `Approvals`; the Approvals tab's label carries the pending count when there is one.
- `ApprovalsList`: a table, 50 a page, newest first: **Requested**, **Agent**, **Tool**, **Input** (the summary), **Expires**, the decision buttons, **Open run**. Empty: `Nothing is waiting for approval` / `Tool calls that need a person show here.`
- The sidebar's Activity entry shows the pending count (`listApprovals({ status: 'pending', limit: 1 }).total`, polled every 30 seconds, only when agent definitions are available) when it is above zero.
- The grants matrix's note becomes: `Ask holds a call until an admin or the agent’s author approves it.`

- [ ] **Step 1: Write the failing tests**

```ts
it('shows Runs and Approvals tabs, with the pending count', …);
it('lists what is waiting, newest first, with a link to each run', …);
it('removes an approval from the list once decided', …);
it('says when nothing is waiting', …);
it('shows the pending count on Activity in the sidebar', …);
it('explains Ask now that approvals exist', …);
it('has no accessibility violations', …);
```

- [ ] **Step 2: Run them to see them fail.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run again**, then the web-ui suite. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add packages/web-ui/src
git commit -m "web-ui: an Approvals tab in Activity, and its count in the sidebar"
```

---

### Task 10: The Claim Explorer names the agent

**Files:**

- Modify: `packages/web-ui/src/components/claims/claim-list.tsx`
- Test: `packages/web-ui/src/components/claims/claim-list.test.tsx`

- An `agent:<agentId>` claim's source reads `agent · <agent name>`, with the agent's name from `useAgents({ includeArchived: true, limit: 200 })` when the user has `agents:read`, and the id otherwise. A winning agent claim gets a badge like the manual one, without the person's revert action.

- [ ] **Step 1: Write the failing tests:** `it('names the agent behind an agent claim', …)`, `it('shows the id when the agent is unknown', …)`, `it('offers no revert on an agent’s claim', …)`.
- [ ] **Step 2: Run them to see them fail.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run again**, then the web-ui suite. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add packages/web-ui/src
git commit -m "web-ui: the Claim Explorer names the agent behind a claim"
```

---

### Task 11: Docs, the infra brief, and a check by hand

**Files:**

- Modify: `docs/api-reference.md` (the approvals routes; graph write tools; that agents call the claims routes as themselves), `docs/local-development.md` (the platform key and `SHIPIT_INTERNAL_API_URL` for the runner), `docs/deployment.md`, `docs/superpowers/specs/2026-10-01-ai-agents-and-workflows-design.md` (a section "As built in Milestone 3a" with D1 to D14 and nothing else), `docs/agent/plans/ai-agents-and-workflows.md` (status)
- Create: `docs/agent/briefs/infra-agents-approvals.md`

The infra brief asks for: migration `0006` at deploy (`GET /api/ai/status` reports `0006`); `SHIPIT_AGENT_PLATFORM_KEY` on `agent-runner` too (it was only on `api-server`); `SHIPIT_INTERNAL_API_URL` on `agent-runner`, the in-cluster URL of `api-server`, and the network path between them. It says how the app shows each is done. It describes no weakness.

- [ ] **Step 1: Write the docs and the brief.** Run `npx prettier --write` on each.
- [ ] **Step 2: Check by hand** (the controller, not an implementer) on an isolated local stack with the platform key: an agent with graph write `ask` sets a property; the run waits; Approve from the transcript; the Claim Explorer shows the agent's claim; a person's manual edit of the same property wins; a denial reaches the model with its reason; an approval left alone expires (TTL lowered for the check); Activity's Approvals tab and the sidebar count follow along.
- [ ] **Step 3: Run the whole gate** and the Postgres and Redis integration suites. Expected: PASS.
- [ ] **Step 4: Commit**

```bash
git add docs
git commit -m "docs: approvals and graph edits by agents; infra brief; as built in Milestone 3a"
```
