---
type: plan
status: active
created: 2026-09-30
updated: 2026-12-27
author: claude-session-2026-09-30
tags: [ai, agents, workflows, mcp, permissions, postgres]
importance: core
---

# AI section: user-defined agents, triggers and workflows (deep dive, pre-spec)

## Goal

Add an **AI** group to the left nav, move the existing AI pages into it, and add a
builder where users define agents (name, instructions, model, tools, per-service
read/write/delete access), attach triggers, chain agents, and eventually compose
LangGraph-style workflows.

This note records the deep dive only. **No option is decided yet** — the user is
reviewing. Full write-up with diagrams:
https://claude.ai/code/artifact/85e0c975-a028-4c6b-90cf-0b3f0832092c

## Findings that constrain the design (verified in code, 2026-09-30)

- **No LLM seam exists.** No LLM SDK in any `package.json`; no `/api/ask`. `/ask` is a
  hard-coded mock (`ask-shell.tsx`, `mock-conversation.ts`). The "Phase 2 LLM seam in
  the reconciliation flow" that `ClaudePlans/07` plans to reuse was never built.
- **`/admin/agent-activity` is a placeholder**; nothing logs MCP tool calls.
  `/configure/mcp` is real.
- **All 8 MCP tools are read-only**, one scope (`mcp:invoke`) unlocks all, no per-tool
  check. Handlers are inline closures inside `server.tool(...)` in
  `packages/mcp-server/src/tools/*.ts` — not callable in-process without a refactor
  (extract plain functions, or use the MCP SDK in-memory transport).
- **No write path to any external service.** `ShipItConnector` is ingest-only; the
  GitHub App manifest is all `read`; the K8s role is `get, list, watch`.
- **No relational store** (no pg/drizzle/prisma/sqlite). Postgres is the planned
  Phase 2 in [api-server-config-persistence-strategy](../decisions/api-server-config-persistence-strategy.md), unbuilt.
- **Event bus is a single BullMQ work queue with one consumer** (`EventKind =
'entities' | 'sync.completed'`; a second `subscribe()` throws). No entity-changed
  event. The webhook receiver acts on `push` and `workflow_run` only.
- **Jobs run inside api-server** (pinned to 1 replica), no `attempts`/`backoff`
  configured anywhere, scheduling uses legacy `repeat: { pattern }` which BullMQ 6
  removed in favour of Job Schedulers (repo pins `^5.79.1`).
- **Reusable UI:** `GraphEditorCanvas` from `@ship-it-ui/graph-editor` (React Flow;
  used by the Schema Editor — the DS ask in `ClaudePlans/08` was fulfilled),
  `WizardDialog`, and the chat set in `@ship-it-ui/shipit` (`AskBar`, `ToolCallCard`,
  `ReasoningBlock`, `Citation`). Gaps: no auto-layout, node positions not persisted.
- **Side finding, out of scope:** `routes/connectors.ts` has no role or capability
  gate — any authenticated member can create, edit and delete connectors.

## Approach (recommended, awaiting user decision)

1. **Runtime:** our own agent loop in a new `agent-runner` process (core-writer
   precedent) on a model SDK, with a tool gateway that enforces grants, pauses for
   approvals, holds credentials and logs every call. Keep a runtime interface so
   Claude Managed Agents can be an optional runtime later.
2. **Storage:** Postgres for definitions, versions, grants, triggers, runs, steps.
   Mirror each agent into the graph as a `ServiceAccount` node (type `ai_agent`).
3. **Permissions:** each tool declares `service` + `effect` (read/write/delete);
   grants are off / allow / ask per service and effect; an agent never exceeds its
   creator; credential scope is the hard ceiling.
4. **UX:** form-first agent editor with a live test panel; canvas only for workflows.
5. **Workflows:** agent chaining as a trigger first; engine choice (own on BullMQ vs
   LangGraph.js) deferred to the workflow phase. Store workflows as our own
   nodes-and-edges JSON so either engine can execute it.

Rejected-for-now alternatives and why are in the linked doc (Managed Agents, Claude
Agent SDK, Mastra, Temporal, Inngest, Vercel Workflow SDK).

## Phases (rough sizes, unvalidated)

| Phase | Ships                                                                    | Size      |
| ----- | ------------------------------------------------------------------------ | --------- |
| 0     | AI nav group; move Ask, MCP Access, Activity; redirects                  | 1–2 days  |
| 1     | Runner, gateway, 8 graph tools, agent editor, manual runs, Ask goes live | 3–4 weeks |
| 2     | Schedules, API/webhook triggers, run B after A, run history              | 2 weeks   |
| 3     | Grant matrix, approval inbox, external MCP, first write tools            | 3–4 weeks |
| 4     | Event triggers via a new fan-out channel                                 | 2 weeks   |
| 5     | Workflow canvas and engine                                               | 4–6 weeks |

## Files to Touch (phase 0 only; later phases get their own spec)

- `packages/web-ui/src/components/layout/sidebar.tsx` — new AI group
- `packages/web-ui/src/components/layout/header.tsx` — breadcrumb `TRAILS`
- `packages/web-ui/src/components/dashboard/quick-actions.tsx`, `components/settings/api-keys-tab.tsx` — hard-coded links
- `packages/web-ui/next.config.mjs` — redirects (none exist today)
- `docs/mcp-tools.md`, `docs/architecture.md` — old MCP Access path

## Status

Deep dive delivered 2026-09-30. The owner answered the four foundation questions on
2026-10-01 — see [agent-platform-v1-foundations](../decisions/agent-platform-v1-foundations.md):
Postgres with infra-applied schema, own runner, Vertex AI for any model, and **all
phases in one first release** (the table above is now build order, not release order).

Infra hand-off written: [infra-postgres-and-vertex-for-agents](../briefs/infra-postgres-and-vertex-for-agents.md)
(not yet sent to the infra repo).

On 2026-10-01 the owner also settled the remaining scope: write and delete tools for
graph edits, external MCP servers and GitHub (including committing changes and opening
a PR); Kubernetes stays read-only; own workflow engine, admins-only agent creation and
per-agent principals accepted as defaults.

**Spec written, awaiting owner review:**
`docs/superpowers/specs/2026-10-01-ai-agents-and-workflows-design.md`. It supersedes the
Approach and Phases sections above where they differ (seven milestones, 16 to 20 weeks,
a separate GitHub "actions" App instead of broader connector-App permissions, AI SDK
Vertex provider as the model layer, `pg` with plain SQL instead of an ORM).

The owner said "go ahead" on 2026-10-01; the spec, brief and notes were committed on
branch `ai-agents-design` (`85aa05c`, not pushed) and the brief was placed in the infra
repo as `docs/agent/status/incoming-brief-agent-platform-postgres-vertex-2026-10-01.md`.

**Implementation plans written, awaiting owner review** (on 2026-10-02 the owner chose
native, in-session execution and had the plans committed and pushed on `ai-agents-design`):

- `docs/superpowers/plans/2026-10-01-ai-nav-section.md` — Milestone 0 (3 tasks).
- `docs/superpowers/plans/2026-10-01-agents-foundation.md` — first half of Milestone 1
  (9 tasks): `@shipit-ai/agents` package, `db/migrations/0001_agents.sql`, `pnpm db:migrate`,
  the `ai` config section, `/api/ai/status`, `/api/ai/models`, the `/api/agents` definitions
  API, and a Vertex probe. Its code was proven in an isolated clone (workspace typecheck,
  full test suite and format check green; SQL exercised on an embedded Postgres). Not yet
  run: the `pg` harness against a real Postgres, the image build, the Vertex probe.

Milestone 1's second half (runner, model layer, tools, runs, UI) is deliberately not
planned yet: its model-client code depends on what the Vertex probe finds.

Two spec corrections were made while planning: `agents` gained a `draft_definition`
column, and `DATABASE_URL` is a plain env placeholder rather than a secrets-registry entry
(a registry entry would be read from GSM at boot, which is the 2026-09-16 crash).

**Milestone 0 (AI nav) implemented** per `docs/superpowers/plans/2026-10-01-ai-nav-section.md`:
routes moved under `/ai`, redirects in `packages/web-ui/legacy-redirects.mjs`, three
placeholder pages (Agents, Workflows, Tools) until their milestones land.

**Milestone 1, first half (foundation) implemented** per
`docs/superpowers/plans/2026-10-01-agents-foundation.md`: `@shipit-ai/agents` package,
`db/migrations/0001_agents.sql`, `pnpm db:migrate`, the `ai` config section,
`/api/ai/status`, `/api/ai/models` and the `/api/agents` definitions API. No runner, model
layer or UI yet.

**Milestone 1, second half (backend) implemented** per
`docs/superpowers/plans/2026-10-03-agent-runner.md`: the `agent-runner` process (BullMQ
worker, Vertex model client, graph read tools via `@shipit-ai/mcp-server/tools`, the run
loop with leases, limits, cancel, chat turns and crash recovery), migration `0003_runs.sql`,
the runs API and live stream in api-server, and the built-in Graph assistant. Approvals
(Milestone 3) are not in it: a tool whose grant is `ask` is not offered yet. Its final review
fixes added migration `0004_agent_usage.sql` (daily token usage by day).

**Milestone 1, UI** per `docs/superpowers/plans/2026-10-04-agents-ui.md`: `GET /api/tools`,
the agents list, the agent editor (draft save with `If-Match`, publish with a diff, versions,
runs, archive), the tools-and-permissions matrix, the test panel, Ask on the Graph assistant,
the run view, and the off-states from `GET /api/ai/status`. Activity, Tools and Workflows
stay placeholders until their milestones. Merged to `main` on 2026-12-13 (pull request #159).

**Milestone 2 (triggers and chaining), merged to `main` on 2026-12-25 (pull request #163)**, per
`docs/superpowers/plans/2026-12-17-agents-triggers.md`: schedules, API runs with the
`agents:run` token scope, signed inbound webhooks, run B after A, the Triggers tab and the
Activity run list; migration `0005`. Every task was reviewed, then the whole branch, and its
findings were fixed. The spec's "As built in Milestone 2" section says what differs, and
[infra-agents-triggers](../briefs/infra-agents-triggers.md) asks the infra repo for its part.
Not deployed yet. The hand-off, with the follow-ups it left: [agents-milestone-2-triggers](../archive/agents-milestone-2-triggers.md).

**Milestone 3a (approvals and graph edits), merged to `main` on 2026-12-28 (pull request #168),
not deployed yet**, per `docs/superpowers/plans/2026-12-26-agents-approvals.md`: a tool granted
Ask pauses the run until a person approves or denies it (from the transcript or Activity →
Approvals), and agents can edit the graph through four tools, each edit an `agent:<id>` claim
that a person's edit outranks; migration `0006`. The spec's "As built in Milestone 3a" says
what differs, and [infra-agents-approvals](../briefs/infra-agents-approvals.md) asks the
infra repo for its part. The hand-off, with what it left open: [agents-milestone-3a-approvals](../archive/agents-milestone-3a-approvals.md).
3b (connections and external MCP) and 3c (the GitHub actions App) follow.

**Checked by hand on 2026-12-18**, on the branch before pull request #163's three review fixes, on an isolated local stack (api-server,
agent-runner and web-ui against a scratch database migrated to `0005` and Redis database 5):

1. A schedule `* * * * *` started a run on each minute tick, shown as `Schedule`; turned off,
   it started none at the next tick; turned on again, it fired at the next tick.
2. A signed `curl` to a webhook trigger answered `202` and started a run; the same delivery
   id answered `200` `duplicate`; a wrong signature and an unknown trigger id answered the
   same `401 INVALID_SIGNATURE`; a signed body that is not JSON answered `400 INVALID_BODY`.
   The secret came back once, on create; a `GET` of the trigger has `hasSecret: true` only.
3. With B following A (`on: any`): a draft run of A started no run of B; each published task
   run of A (by hand, from the webhook and from the schedule) started one run of B, which
   the run page shows as `After another run` with a link to A's run. B received A's whole
   run, its error included.
4. Not checked by hand: a token with `agents:run` and `agents:read`. Tokens need sign-in and
   the Neo4j token store, which the local stack does not run; the api-server integration
   suite covers it.
5. Activity listed all of these, newest first, with what started each and, for runs started
   by hand, who did.
6. Without `SHIPIT_AGENT_PLATFORM_KEY`: the `key` check failed while agents stayed available,
   the dialog's `From a webhook` option was disabled with the check's reason, the webhook
   and creating a webhook trigger answered `503`, and the schedule kept firing.

Every run ended `MODEL_ERROR`: the machine's Google credentials had expired (`invalid_rapt`),
so no model answered. Nothing in the trigger path depends on it. Its follow-ups merged as
pull request #166.

**Milestone 3 is split in three plans**: 3a approvals and graph edits by agents, 3b connections
and external MCP servers, 3c the GitHub actions App and its tools. The 3a plan,
`docs/superpowers/plans/2026-12-26-agents-approvals.md`, was approved on 2026-12-27 and
built in pull request #168.

## Related

- [api-server-config-persistence-strategy](../decisions/api-server-config-persistence-strategy.md) — Postgres as planned Phase 2; scheduler must leave api-server before replicas > 1
- [mcp-token-auth-stage-2a](../decisions/mcp-token-auth-stage-2a.md) — per-tool scope granularity is a listed revisit trigger
- [core-writer-runs-as-its-own-process](../decisions/core-writer-runs-as-its-own-process.md) — precedent for the agent-runner process
- [bullmq-5-forbids-colons-in-queue-names-and-job-ids](../scars/bullmq-5-forbids-colons-in-queue-names-and-job-ids.md) — applies to any new queue
- [redis-memory-limit-below-dataset-oomkills](../scars/redis-memory-limit-below-dataset-oomkills.md) — why transcripts must not live in Redis
