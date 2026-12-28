---
type: status
status: active
created: 2026-12-27
updated: 2026-12-28
summary: Milestone 3a is built, reviewed and checked by hand on agents-approvals; pull request #168 is open, a merge only when the owner asks; then the 3b and 3c plans
branch: agents-approvals
done_when: pr:168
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

# Agents Milestone 3a (approvals and graph edits): built, reviewed and checked by hand; pull request #168 is open

## What is done

- All 11 tasks of `docs/superpowers/plans/2026-12-26-agents-approvals.md` are built on
  `agents-approvals`, each with its own review and fix rounds, then a whole-branch review and
  one fix wave. When this was updated the branch had been pushed at `6790aa9` plus this
  note's commit; check with `git ls-remote --heads origin agents-approvals`.
- Decisions taken while building it that settle the spec's text are in the spec's section
  "As built in Milestone 3a" (D1 to D14, then R6, R7, R9, R10, R12, R13, R14 and the rest).
  The most visible: a person's claim on a property always wins over an agent's, under every
  resolution strategy (R12); an agent's creator needs `agents:run` to decide its approvals
  (R13); a run that ends leaves no approval or call pending (R14).
- On `6790aa9`: build, typecheck, every unit suite, lint and format pass; the Postgres and
  Redis integration suites pass (agents 143, agent-runner 92, api-server 125). The Neo4j
  suites, including new cases for agent claims, have not run yet: CI runs them on a pull
  request.
- The check by hand (Task 11 Step 2) passed on 2026-12-28 on an isolated stack with Gemini:
  a write granted Ask parks the run; approve and deny from the transcript and from Activity →
  Approvals; the agent's claim in the Claim Explorer; a person's edit winning, also over a
  newer agent claim; a denial's reason reaching the model; an approval expiring.
- `docs/agent/briefs/infra-agents-approvals.md` asks the infra repository for migration
  `0006`, the platform key on `agent-runner` and `SHIPIT_INTERNAL_API_URL`.

## What the owner has not decided yet

- Whether an agent's claim should also beat a fresher connector claim on properties that do
  not resolve manual-override-first. The spec's wording suggests it should; the plan's D9
  covered only manual-override-first, and the code follows D9.
- Whether an admin should be able to remove an agent's claim. In 3a a person can only outrank
  it (R9).
- The plan's decisions D1 to D14 were the plan author's; the owner has not reviewed them one
  by one.

## What is left, in order

1. Pull request #168 (`agents-approvals` into `main`) was opened on 2026-12-28 at the owner's
   request; check its state with `gh pr view 168`. Watch the Neo4j suites in its CI run. A
   merge only when the owner asks, on GitHub
   ([integrate-through-pull-requests](../instructions/integrate-through-pull-requests.md)).
2. Seen in the check by hand, not fixed: at about 1370 px wide the Approvals table is wider
   than the page, so Deny and "Open run" sit behind a horizontal scroll.
3. Not confirmed against a live model: a Claude model accepting the write tools' strict input
   schemas. The project's Claude quota answered 429 on 2026-12-28, as it did in October.
4. Then the plans for 3b (connections and external MCP servers) and 3c (the GitHub actions
   App and its tools).

## What the next person needs to know

- **Local services.** Start the existing containers with `docker start docker-postgres-1
docker-redis-1` and stop them again after; never run the compose file from a worktree.
  Integration settings are in `docs/local-development.md` ("Testing"); use Redis database 15
  for test queues and flush it when done. Never point `NEO4J_TEST_URI` at the local dev graph.
- **Builds and the dev server** rewrite `packages/web-ui/next-env.d.ts` (which then fails
  `format:check`) and can create `packages/web-ui/AGENTS.md`; restore the first and delete
  the second.
- **Commits.** Plain messages, no `Co-Authored-By` or other AI trailer; tell implementer
  subagents so.
- **Public repository.** No commit, comment, doc or note describes a weakness.
- **Subagents** often lose their connection mid-turn: check `git status`, then resume them
  with a message rather than starting over.
- **Reviews earn their cost.** In 3a the per-task reviews sent six of eleven tasks back for
  fixes, implementers' own concerns led to four more fixes before review, and the
  whole-branch review found five issues no single task showed.
- **The check by hand** used: a throwaway Neo4j container (`neo4j:5-community`, `--rm`, bound
  to 127.0.0.1 on other ports, `docker/neo4j/init.cypher` applied, one seeded
  `LogicalService`) so the dev graph is untouched; a scratch database prepared with
  `pnpm db:bootstrap` and `pnpm db:migrate`; Redis database 5; a scratch
  `shipit.config.yaml` plus a hand-written `shipit.config.local.yaml` (dev user with
  `capabilities: ['*']`, no connector instances, `ai.runner.apiUrl: http://localhost:3001`);
  a throwaway `SHIPIT_AGENT_PLATFORM_KEY`; api-server and agent-runner started with
  `SHIPIT_CONFIG` and `GOOGLE_CLOUD_PROJECT`; the web UI on its own config (port 3001). To
  test expiry, move one approval's `expires_at` into the past; the runner's sweep picks it up
  within seconds. Model calls answered 403 until the owner re-ran
  `gcloud auth application-default login`; restart the runner after a re-login.

## Not part of this work

- Deploying Milestones 1 to 3a; the owner says when. Infra briefs to send:
  `docs/agent/briefs/infra-agents-triggers.md` and `docs/agent/briefs/infra-agents-approvals.md`.
