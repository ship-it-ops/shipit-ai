---
type: status
status: active
created: 2026-12-17
updated: 2026-12-17
summary: Milestone 2 plan (docs/superpowers/plans/2026-12-17-agents-triggers.md) awaits owner review of its 12 decisions; then build its 13 tasks on agents-triggers
branch: agents-triggers
done_when: branch:agents-triggers
paths:
  [
    docs/superpowers/plans/2026-12-17-agents-triggers.md,
    packages/agents/src/trigger*,
    packages/agent-runner/src/triggers/*,
    packages/api-server/src/routes/trigger*,
    db/migrations/0005_triggers.sql,
  ]
---

# Agents Milestone 2 (triggers and chaining): the plan is written on agents-triggers and waits for the owner’s review; nothing is built

## What is done

- The implementation plan for Milestone 2 is at
  `docs/superpowers/plans/2026-12-17-agents-triggers.md`: 13 tasks, test-first, against `main`
  at `02602f6`. It was written from the approved spec
  (`docs/superpowers/specs/2026-10-01-ai-agents-and-workflows-design.md`, §Triggers and the
  Milestone 2 row) and from the code, not from a scratch build: no line of it has been run.
- The branch `agents-triggers` exists. On 2026-12-17 it was checked out in the main checkout:
  the worktree the plan was written in was removed so the owner could read the plan there.
  When this was written the branch held the plan and this note only, and had not been pushed.
- Baseline on the branch before any change: `pnpm turbo build typecheck test lint` passed
  (40 of 40 tasks) with `SHIPIT_API_URL=http://localhost:3001` and
  `SHIPIT_WEB_ORIGIN=http://localhost:3000` set. Without them the web-ui build fails in a
  worktree, because the local config file exists only in the main checkout. The integration
  suites were not run: the dev Postgres and Redis containers were not up.

## What is left, in order

1. **The owner reviews the plan**, in particular its section "Decisions this plan makes that
   the spec leaves open" (D1 to D12), and chooses how it is executed (subagent-driven or in
   the session).
2. Execute the 13 tasks. Start Postgres and Redis from the main checkout first
   (`pnpm start:infra`), never from the worktree.
3. Task 13's check by hand, then record what was seen in
   [ai-agents-and-workflows](../plans/ai-agents-and-workflows.md).
4. A pull request when the owner asks for one
   ([integrate-through-pull-requests](../instructions/integrate-through-pull-requests.md)).

## What the next person needs to know

- On 2026-12-17 the owner was shown three recommendations and answered "Yeah go ahead and
  tackle it": build the platform key (`SHIPIT_AGENT_PLATFORM_KEY`) handling in this milestone
  so webhook secrets can be sealed, instead of moving webhooks to Milestone 3; take migration
  number `0005` here (the parked `knowledge-k1b` branch has no migration yet); triggers target
  agents only until workflows exist. The other decisions in the plan (D1 to D12) are the
  plan author's and had not been reviewed.
- The spec's `trigger_firings` cannot store a `duplicate` outcome under its own primary key;
  the plan's D2 is how that is resolved.
- `packages/agents` does not depend on `@shipit-ai/shared`, so the plan validates a cron with
  `cron-parser` (the version BullMQ already installs) instead of `isCrontabShape`.
- Infra: the first agents brief already asked for the platform key on `api-server`; whether
  portal-demo has it was not checked. Task 13 writes a short brief for what this milestone
  adds.
- Not part of this work: deploying Milestone 1 (the owner said they will say when), and the
  open questions listed in the archived hand-off
  (`docs/agent/archive/ai-agents-platform-handoff.md`, "Waiting on the owner").
