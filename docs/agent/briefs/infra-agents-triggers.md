# Infra brief — agent triggers: migration `0005`, the platform key and the webhook path

**For:** `Ship-It-Ops/shipit-ai-infra`. **From:** app repo, 2026-12-18. **Follows:**
[infra-postgres-and-vertex-for-agents](infra-postgres-and-vertex-for-agents.md) and
[infra-agent-runner](infra-agent-runner.md). **Needed with:** the release that contains
agent triggers (branch `agents-triggers`).
**Plan:** `docs/superpowers/plans/2026-12-17-agents-triggers.md` in the app repo.

You are working in the infra repo. Read its `docs/agent/MANIFEST.md`, `status/` and
`instructions/` first; its standing instructions apply. Where this says "infra decides",
pick what fits the repo's conventions and record it.

## What the app now has

Agents can be started by a schedule, by a signed webhook and by another agent's finished
run. `api-server` takes the webhooks; `agent-runner` fires the schedules and the chains, on
the existing Redis. No new service, image, database or Google role.

## Required changes

### 1. Migration `0005` at deploy

`db/migrations/0005_triggers.sql` adds the `triggers` and `trigger_firings` tables and two
columns on `runs`. Apply it with the existing migration hook, before or with the new
images.

**Done when:** `GET /api/ai/status` reports the `schema` check green with "The schema is at
0005."

### 2. `SHIPIT_AGENT_PLATFORM_KEY` on `api-server`

The first brief already asked for this: 32 random bytes, standard base64, delivered through
ESO as an env var. Confirm it is there, with no trailing newline. It seals webhook trigger
secrets, so keep it stable: after a new value, every webhook's secret has to be replaced.
`agent-runner` does not need it in this release.

**Done when:** `GET /api/ai/status` reports the `key` check green ("The platform key is
set.").

### 3. The webhook path reachable without sign-in

`POST /api/triggers/<id>/webhook` must be reachable from outside, as `/api/webhooks/github`
is. The id is a UUID. The app authenticates each request by its signature, so nothing in
front of `api-server` should ask for a sign-in on this path. Pass the body and the
`X-ShipIt-Signature` and `X-ShipIt-Delivery` headers through unchanged. If the ingress
already routes all of `/api` there with no sign-in of its own, nothing changes; say so in
your notes.

**Done when:** from outside the cluster, this answers `401` with the app's JSON error code
`INVALID_SIGNATURE`:

```bash
curl -i -X POST https://<host>/api/triggers/00000000-0000-0000-0000-000000000000/webhook
```

## Not in this brief

- `SHIPIT_AGENT_PLATFORM_KEY` for the runner (a later milestone).
- Any change to Redis or Postgres sizing.

## How the app checks it

The three checks above. Then, on portal-demo, a webhook trigger created on a published
agent's Triggers tab answers a signed request with `202` and a run id, and AI → Activity
lists that run as started by a webhook. The
signed `curl` is in `docs/api-reference.md`, under "Trigger webhook".
