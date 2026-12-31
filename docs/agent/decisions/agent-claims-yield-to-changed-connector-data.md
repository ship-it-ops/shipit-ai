---
type: decision
status: active
created: 2026-12-31
updated: 2026-12-31
summary: Agent edits stand until the connector's value changes (value_since), then the connector wins; a person's claim always wins; admins can remove agent claims
paths:
  [
    packages/shared/src/config/source-reliability.ts,
    packages/core-writer/src/claims/resolver.ts,
    packages/api-server/src/routes/claims.ts,
  ]
---

# An agent's claim yields to connector data that changed after it; an admin may remove an agent's claim

## Context

Milestone 3a (#168) built agent claims under the plan's D9: an agent's claim ranks right after a person's, so under manual-override-first it beat every connector, whatever its age; and in 3a no person could remove an agent's claim, only outrank it (ruling R9). The spec said "an agent's wins over connectors". Both points were left to the owner after the build.

## Decision

The owner, 2026-12-30:

- "Agent claim versus a newer connector claim: the newer connector data wins. The spec, which says an agent's claim wins over connectors, should be corrected to match."
- "An admin may delete an agent's claim."
- "A person's claim still beats an agent's, unchanged."

Asked what "newer" should mean, since connectors re-stamp claims, the owner chose "The source's value changed": an agent's edit stands until the connector reports a value different from what it had before the edit.

So core-writer keeps `value_since` on each connector claim (when its value last changed, kept across re-writes of an unchanged value; a claim new to the node, such as one from another cluster or org, takes the time its value was first seen in the property's other connector claims, so a new reporter of a known value is not a change), and the shared `resolutionCandidates` rule, used by both resolvers, sets an agent claim aside once a connector's value changed after it, and otherwise lets it stand over older connector data under every strategy. Admins remove an agent's claim with `DELETE /api/claims/:entityId/:propertyKey/manual?agent=<agentId>` or from the Claim Explorer. Plan: `docs/superpowers/plans/2026-12-31-agent-claims-owner-decisions.md`.

## Alternatives considered

- **Compare sync times (`ingested_at`).** Rejected by the owner: core-writer re-writes every claim of a node whenever any of its properties changes, or once the 30-day idempotency window lapses, so an unchanged connector value would look newer and undo agent edits with no change at the source.
- **Keep D9 (agents always beat connectors under manual-override-first).** Rejected by the owner: newer data from the system of record should win.

## What would change this

A connector that can report when a value changed at the source itself (rather than when ShipIt saw it change) would let `value_since` come from the source. A second kind of non-person writer besides agents would need its own place in the rule.
