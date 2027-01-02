---
type: decision
status: active
created: 2026-12-31
updated: 2027-01-02
summary: Agent edits, and people's under LATEST_TIMESTAMP, stand until the winning connector's value changes (value_since), then the connector wins; a person's claim always beats an agent's; admins can remove agent claims
paths:
  [
    packages/shared/src/config/source-reliability.ts,
    packages/core-writer/src/claims/resolver.ts,
    packages/api-server/src/routes/claims.ts,
  ]
---

# An agent's claim yields to connector data that changed after it; an admin may remove an agent's claim

> Changed 2027-01-02: only the winning connector's change counts, and people's claims get the same test under LATEST_TIMESTAMP (see "Decisions of 2027-01-02").

## Context

Milestone 3a (#168) built agent claims under the plan's D9: an agent's claim ranks right after a person's, so under manual-override-first it beat every connector, whatever its age; and in 3a no person could remove an agent's claim, only outrank it (ruling R9). The spec said "an agent's wins over connectors". Both points were left to the owner after the build.

## Decision

The owner, 2026-12-30:

- "Agent claim versus a newer connector claim: the newer connector data wins. The spec, which says an agent's claim wins over connectors, should be corrected to match."
- "An admin may delete an agent's claim."
- "A person's claim still beats an agent's, unchanged."

Asked what "newer" should mean, since connectors re-stamp claims, the owner chose "The source's value changed": an agent's edit stands until the connector reports a value different from what it had before the edit.

So core-writer keeps `value_since` on each connector claim (when its value last changed, kept across re-writes of an unchanged value; a claim new to the node, such as one from another cluster or org, takes the time its value was first seen in the property's other connector claims, so a new reporter of a known value is not a change), and the shared `resolutionCandidates` rule, used by both resolvers, sets an agent claim aside once a connector's value changed after it, and otherwise lets it stand over older connector data under every strategy. Admins remove an agent's claim with `DELETE /api/claims/:entityId/:propertyKey/manual?agent=<agentId>` or from the Claim Explorer. Plan: `docs/superpowers/plans/2026-12-31-agent-claims-owner-decisions.md`.

## Decisions of 2027-01-02

The owner accepted both recommendations put to them ("yeah that is fine", "Ok"):

- **Only a change in the winning connector's value sets an agent's edit aside.** The winner is what the property's strategy picks among the connector claims alone. Before, a change in any connector's value did, and the winning connector's older value, the one the agent had corrected, came back.
- **Under LATEST_TIMESTAMP a person's claim no longer loses to a connector value that was only re-stamped.** It stands until the winning connector's value changes after it.

The agent's reading, not separately confirmed: under MERGE_SET there is no single winner, so any connector's change still counts; and connectors still compete with each other on `ingested_at` under LATEST_TIMESTAMP.

## Alternatives considered

- **Compare sync times (`ingested_at`).** Rejected by the owner: core-writer re-writes every claim of a node whenever any of its properties changes, or once the 30-day idempotency window lapses, so an unchanged connector value would look newer and undo agent edits with no change at the source.
- **Keep D9 (agents always beat connectors under manual-override-first).** Rejected by the owner: newer data from the system of record should win.

## What would change this

A connector that can report when a value changed at the source itself (rather than when ShipIt saw it change) would let `value_since` come from the source. A second kind of non-person writer besides agents would need its own place in the rule.
