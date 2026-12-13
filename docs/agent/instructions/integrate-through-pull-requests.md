---
type: instruction
status: active
created: 2026-12-13
updated: 2026-12-13
summary: 'Integrate a branch into main only through a pull request: never merge into main locally; the pull request runs its checks and is merged from there.'
source: user
---

# Integrate a branch into main only through a pull request: never merge into main locally; the pull request runs its checks and is merged from there.

## Instruction

"ALWAYS open a PR we do not want to merge locally - we let the PR run and do it's tests and merge from there" (the user, 2026-12-13)

## How to apply

When work on a branch is ready to integrate, the route is a pull request into main, never a local merge. Do not offer or run a local merge into main (git merge into main, or pushing a locally merged main). Merging happens on GitHub after the pull request has run its checks.

## To revoke

Tell the agent the rule no longer applies; it is then archived as revoked.
