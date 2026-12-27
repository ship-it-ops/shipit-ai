---
type: status
status: active
created: 2026-12-27
updated: 2026-12-27
summary: Build docs/superpowers/plans/2026-12-26-agents-approvals.md (11 tasks) subagent-driven on agents-approvals; a PR only when the owner asks
branch: agents-approvals
done_when: branch:agents-approvals
paths:
  [
    docs/superpowers/plans/2026-12-26-agents-approvals.md,
    db/migrations/0006_approvals.sql,
    packages/agents/src/approval-store.ts,
    packages/agents/src/run-token.ts,
    packages/agents/src/graph-write-tools.ts,
    packages/agent-runner/src/loop/agent-loop.ts,
    packages/agent-runner/src/tools/graph-write-tools.ts,
    packages/api-server/src/routes/approvals.ts,
    packages/api-server/src/middleware/require-auth.ts,
  ]
---

# Agents Milestone 3a (approvals and graph edits): the plan is approved; the next agent builds it on agents-approvals, subagent-driven

## What is done

- The implementation plan for Milestone 3a is at
  `docs/superpowers/plans/2026-12-26-agents-approvals.md`: 11 tasks, test-first. It was written
  from the approved spec (`docs/superpowers/specs/2026-10-01-ai-agents-and-workflows-design.md`)
  and from reads of the code it changes (the run loop and stores, the manual-edit and
  relation-edit services and routes, `require-auth`, the claim-priority code, and the agents
  web UI). No line of it has been run.
- Milestone 2 and its follow-ups are on `main` (#163, #166, and the archived hand-off
  [agents-milestone-2-triggers](../archive/agents-milestone-2-triggers.md)).
- The branch `agents-approvals` holds the plan, this note, and a merge of `main` at `4051124`.
  When this was written it had been pushed; check with
  `git ls-remote --heads origin agents-approvals`.

## What the owner said

- 2026-12-26: shown a three-part split of Milestone 3 (3a approvals and graph edits; 3b
  connections and external MCP servers; 3c the GitHub actions App and its tools) and five
  spec choices never confirmed (an agent's claims rank just below `manual`; deletes are never
  unattended; admins and the agent's author decide approvals; GitHub writes use a separate
  actions App; every `github.*` tool goes through it), the owner answered "Then continue".
  That was taken as accepting the split and those choices.
- 2026-12-27: asked whether the plan captures what they want, and whether to build it with a
  fresh agent and reviewer per task (recommended) or in the session, the owner answered
  "Yeah please go ahead - then create the handoff for the next agent". Read as: the plan is
  approved, it is built subagent-driven, by the next agent. If that reading is in doubt,
  confirm the execution method in one line before dispatching.
- The plan's own decisions D1 to D14 are the plan author's; the owner has not reviewed them
  one by one.

## What is left, in order

1. Execute the 11 tasks with `superpowers:subagent-driven-development` on `agents-approvals`.
   The owner reads plans and code in their IDE on the main checkout, so work there unless
   they say otherwise.
2. Task 11 Step 2, the check by hand on an isolated local stack, is the controller's, after
   the whole-branch review.
3. A pull request only when the owner asks; a merge only when asked, on GitHub
   ([integrate-through-pull-requests](../instructions/integrate-through-pull-requests.md)).
4. Then the plans for 3b and 3c.

## What the next person needs to know

From building Milestone 2 the same way:

- **Local services.** Start the existing containers with `docker start docker-postgres-1
docker-redis-1` and stop them again after; never run the compose file from a worktree.
  The integration suites' settings are in `docs/local-development.md` ("Testing"); use Redis
  database 15 rather than 0 so test queues stay out of the dev data, and flush it when done.
  Never point `NEO4J_TEST_URI` at the local dev graph: those suites write to it; they run in
  CI.
- **Builds.** In a worktree the web-ui build needs `SHIPIT_API_URL` and `SHIPIT_WEB_ORIGIN`
  set (CI's values, in `.github/workflows/ci.yml`). Restore `packages/web-ui/next-env.d.ts`
  after a build, and delete a generated `packages/web-ui/AGENTS.md`.
- **Commits.** Plain messages, no `Co-Authored-By` or other AI trailer, whatever a harness
  default says; tell implementer subagents so in their dispatch.
- **Public repository.** No commit, comment, doc or note describes a weakness. Two security
  design questions raised by the Milestone 2 reviews went to the owner directly and stay out
  of the repository.
- **CodeQL.** It flagged a regex in the platform-key check (Milestone 2); prefer plain string
  handling in code that reads keys and tokens.
- **Subagents** sometimes lose their connection mid-turn: check `git status`, then resume
  them with a message rather than starting over.
- **Reviews earn their cost.** In Milestone 2 the per-task reviews found real defects in four
  of thirteen tasks, and an implementer found a defect in the plan itself (a firing whose run
  could not be queued left a failed run per retry). Keep the per-task and whole-branch
  reviews.
- **The check by hand** needs the platform key exported, a scratch database created in the
  local Postgres and prepared with `pnpm db:bootstrap` and `pnpm db:migrate`, Redis database
  5, and a copy of the config with `frontend.devUser.capabilities: ['*']`, no connector
  instances, and `SHIPIT_CONFIG` pointing at it for api-server and agent-runner. The web UI
  reads the repository's own local config, which points at port 3001. Model answers need
  fresh Google credentials (`gcloud auth application-default login`, the owner's to run); the
  approval and graph-edit paths do not depend on them. Tear all of it down afterwards.

## Not part of this work

- Deploying Milestones 1 to 3a; the owner says when. Infra briefs to send:
  `docs/agent/briefs/infra-agents-triggers.md`, and the one Task 11 writes.
- The two security design questions above, which are the owner's to decide.
