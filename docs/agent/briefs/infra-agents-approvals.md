# Infra brief — agent approvals and graph edits: migration `0006` and the runner's route to the API

**For:** `Ship-It-Ops/shipit-ai-infra`. **From:** app repo, 2026-12-28. **Follows:**
[infra-agents-triggers](infra-agents-triggers.md) and
[infra-agent-runner](infra-agent-runner.md). **Needed with:** the release that contains
approvals and graph edits by agents (branch `agents-approvals`).
**Plan:** `docs/superpowers/plans/2026-12-26-agents-approvals.md` in the app repo.

You are working in the infra repo. Read its `docs/agent/MANIFEST.md`, `status/` and
`instructions/` first; its standing instructions apply. Where this says "infra decides",
pick what fits the repo's conventions and record it.

## What the app now has

A tool call that an agent's grants mark "ask" waits for a person to approve or deny it,
and an agent can edit the knowledge graph through four tools. The `agent-runner` makes
those edits by calling `api-server` over HTTP as the agent. No new service, image,
database or Google role.

## Required changes

### 1. Migration `0006` at deploy

`db/migrations/0006_approvals.sql` adds the `approvals` table and links it to tool calls.
Apply it with the existing migration hook, before or with the new images.

**Done when:** `GET /api/ai/status` reports the `schema` check green with "The schema is at
0006."

### 2. `SHIPIT_AGENT_PLATFORM_KEY` on `agent-runner` too

`api-server` already has it (the first brief and the triggers brief asked for it). Give
`agent-runner` the **same** value, delivered the same way: an env var through ESO, 32
random bytes in standard base64, no trailing newline. The runner uses it to sign a token
for each run; the API checks the token with the same key, so the two must match.

**Done when:** the runner's start log no longer says `graph write tools are not offered`
(with the missing setting named). That line is absent only when the key and item 3 are both
in place.

### 3. `SHIPIT_INTERNAL_API_URL` on `agent-runner`, and the network path

Set `SHIPIT_INTERNAL_API_URL` on `agent-runner` to the in-cluster URL of `api-server`, for
example `http://api-server:3001` (infra decides the exact service name and namespace). The
app reads it as `ai.runner.apiUrl`. Use the cluster-internal address, not the public host:
the calls need no sign-in from outside and should not leave the cluster.

`agent-runner` must be able to open connections to `api-server` on port 3001. If the
cluster has NetworkPolicies, add an egress rule on the runner and an ingress rule on the
API for that path. Nothing else needs to reach the runner; it still serves no HTTP.

**Done when:** an agent with graph write set to "ask" or "allow" makes an edit, and the
Claim Explorer shows the value as a claim from `agent · <agent name>` (the claim's source
is `agent:<agent id>`). Until items 2 and 3 are both done, the write tools are not offered
and the agent cannot make such an edit.

## Not in this brief

- Any change to Redis or Postgres sizing.
- A new Google role or Secret Manager container.

## How the app checks it

The three checks above. Then, on portal-demo, an agent with a graph write tool granted
"ask" starts a run that tries to set a property; the run shows as waiting for approval,
AI → Activity → Approvals lists the call, and approving it lets the run finish and leaves
an `agent:` claim on the entity.
