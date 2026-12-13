---
type: status
status: completed
created: 2026-11-02
updated: 2026-12-03
author: claude-session-2026-11-02
branch: security-round-11
agent: none between sessions
tags: [security, dependabot, pnpm, audit]
importance: standard
---

# Security round 11 is on `security-round-11`, extended 2026-12-03 (next, hono, cross-spawn, ws, glob, minimatch); draft PR #150

> Completed: pull request #150 is merged

## Scope

Root `package.json` (`pnpm.overrides` gains `@hono/node-server`, `glob@10`, `minimatch@10`) and
`pnpm-lock.yaml`; the eleventh round in `decisions/dependabot-resolution-strategy.md`; the
round-10 status note archived.

## Why

The audit on `12b2635` (round 10's merge) found three moderates published 10-28 to 10-30, none a
Dependabot alert yet. The strategy note's 2026-11-02 section has the per-package reasoning, the
tooling note (`pnpm update` now drags rolldown along; use an override plus
`pnpm install --lockfile-only`), and the one residual: minimatch 3.1.5 under eslint 9, which has
no fix and whose vulnerable code does not exist in 3.x.

## State

Three fix commits, each verified on its own (`turbo typecheck test build` 39/39; audit 5 → 1;
lint unchanged at 18 warnings, 0 errors). Round 10's `sha-12b2635` was deployed at the start of
this round (infra deploy run 41583754595). Draft PR #150 opened 2026-11-02; the owner marks it ready
(that starts the public review job) and merges. After merge: audit on the merge SHA, then build-images and deploy, as for round 10.

## Extended 2026-12-03

The draft sat for a month and the audit on its head grew to 18 findings, so three more commits
went onto the same branch: next 16.4.6; hono 4.13.23, cross-spawn 7.1.2 and ws 8.23.1 (lockfile
only); glob 14.0.7 and minimatch 11.0.10 (override floors). `pnpm audit` on the head reports no
known vulnerabilities, the old minimatch 3 residual included. Verified on the final tree; the
strategy note's 2026-12-03 section has the details. Still a draft: the owner marks it ready and
merges, then audit on the merge SHA, build-images and deploy.

CI on the extended head first failed Integration on `manual-edit.integration.test.ts` test 7,
unrelated to the dependencies: it used the fixed date `2026-12-01` as "newer than now" and so
began failing on that date on every branch. Fixed on this branch with a relative timestamp
(`0ad9696`). Marked ready 2026-12-03. Marking a draft ready does not start the review job
(`ci.yml` has no `ready_for_review` trigger and a re-run keeps the draft payload); it needs a
push after the PR is ready.

## Done when

PR #150 merged: `gh pr view 150 --json state -q .state` prints `MERGED` (the branch is
deleted on merge, so `git ls-remote --exit-code --heads origin security-round-11` exiting
non-zero is the same signal).
