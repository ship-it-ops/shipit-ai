---
type: status
status: completed
created: 2026-12-17
updated: 2026-12-18
summary: Agents Milestone 2 (triggers and chaining) is built, reviewed and checked by hand on agents-triggers; next is a pull request when the owner asks for one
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

# Agents Milestone 2 (triggers and chaining) is built on agents-triggers; next is its pull request

> Completed: pull request #163 for branch agents-triggers is merged

## What is done

- All 13 tasks of `docs/superpowers/plans/2026-12-17-agents-triggers.md`, built test-first
  on `agents-triggers` (from `main` at `02602f6`), each reviewed. A whole-branch review
  followed; its findings were fixed in one wave and that wave re-reviewed. The branch was
  squash-merged as `6f7ee23` (pull request #163), so its own commits are not on `main`.
- Checked by hand on 2026-12-18 on an isolated local stack; what was seen is under
  "Checked by hand" in [ai-agents-and-workflows](../plans/ai-agents-and-workflows.md).
- Where the code differs from the spec: the spec's section "As built in Milestone 2".
  What infra must do: [infra-agents-triggers](../briefs/infra-agents-triggers.md).
- When this was written the branch had not been pushed; check with
  `git ls-remote --heads origin agents-triggers`.

## What is left, in order

1. A pull request when the owner asks for one
   ([integrate-through-pull-requests](../instructions/integrate-through-pull-requests.md)).
   The repository is public: CI's review posts on a non-draft pull request.
2. The infra brief goes to the infra repository (migration `0005` at deploy, the platform key
   on `api-server`, the webhook path reachable without sign-in).
3. Known follow-ups, none blocking:
   - The sidebar still marks Activity as "Soon" although the page is built.
   - A run under one second shows `0 s` on the run page.
   - The copy buttons' `aria-label` hides "Copied" and the copy-failure text from screen
     readers.
   - Edit, Delete and Replace secret have the same accessible name in every row of the
     Triggers tab.
   - The Activity list can step back a page on a stale total.
   - A rate-limit refusal from the global limiter carries `INTERNAL_ERROR` (pre-existing).
4. Two questions the reviews raised about the webhook's signing scheme and the API server's
   proxy settings were reported to the owner directly; they are the owner's to decide.

## What the next person needs to know

- The plan's twelve decisions (D1 to D12) and every ruling made during the build were given
  to the owner in the session's final report; the spec's "As built" section records the ones
  that change behaviour.
- Running the stack locally for triggers needs `SHIPIT_AGENT_PLATFORM_KEY`
  (`docs/local-development.md`). Model calls need fresh Google credentials on this machine.
- Not part of this work: deploying Milestones 1 and 2 (the owner says when), and the open
  questions in `docs/agent/archive/ai-agents-platform-handoff.md`, "Waiting on the owner".
