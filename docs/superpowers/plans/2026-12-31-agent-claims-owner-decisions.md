# Agent Claims: Newer Connector Data and Admin Removal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Carry out the owner's two decisions of 2026-12-30 on agent claims: a connector's data that changed after an agent's edit wins over that edit, and an admin may remove an agent's claim. A person's claim still beats an agent's, unchanged.

**Architecture:** core-writer records on each connector claim when its value last changed (`value_since`), keeping it across re-writes while the value is unchanged. The shared `resolutionCandidates` rule, used by both resolvers, then sets an agent claim aside when a connector's value changed after it, and otherwise lets the agent's edit stand over older connector data under every strategy. The manual-claim revert route gains `?agent=<agentId>` for admins, the audit event records which claim a revert removed, and the Claim Explorer offers admins a Remove action on an agent's claim.

**Tech Stack:** TypeScript, Neo4j (claims as JSON on nodes), Fastify 5, Next.js 16, React 19, Vitest 4.

**Spec:** `docs/superpowers/specs/2026-10-01-ai-agents-and-workflows-design.md` (§Tool sources "Graph, write" and "As built in Milestone 3a"), corrected by this plan's Task 4. The owner's decisions, in their words (2026-12-30):

1. "Agent claim versus a newer connector claim: the newer connector data wins. The spec, which says an agent's claim wins over connectors, should be corrected to match."
2. "An admin may delete an agent's claim."
3. "A person's claim still beats an agent's, unchanged."

Asked what "newer" means, given that connectors re-stamp claims, the owner chose: "The source's value changed": an agent's edit stands until the connector reports a value different from what it had before the edit.

## Decisions this plan makes

- **E1. `value_since`.** An optional ISO 8601 field on `PropertyClaim`: when this source started asserting this value. Only core-writer's claim merge sets it, on every incoming claim:
  - an existing claim from the same `source`, `source_id` and `property_key` holds an equal value (`isDeepStrictEqual` from `node:util`): keep `existing.value_since ?? existing.ingested_at`;
  - otherwise: the incoming claim's `ingested_at`.
    Claims written by people and agents (api-server) never carry it.
- **E2. When an agent claim stands.** A connector claim is any claim whose source key is not `manual`, `verified` or `agent`. Its change time is `value_since ?? ingested_at`. An agent claim is current when no connector claim of the property has a change time later than the agent claim's `ingested_at` (equal counts as not later). `resolutionCandidates(claims)`:
  1. a person's claim (`manual:`/`verified:`) exists → drop agent claims (unchanged);
  2. else, at least one agent claim is current → only the current agent claims are candidates;
  3. else → drop agent claims.
     This holds under every strategy, because both resolvers call it before the strategy runs.
- **E3. No backfill.** Connector claims written before this change carry no `value_since` and count from `ingested_at`. That is safe: Milestone 3a is not deployed, so no agent claim can predate this change. The first merge after deploy seeds `value_since` from the stored claim's `ingested_at` (E1).
- **E4. Removing an agent's claim.** `DELETE /api/claims/:entityId/:propertyKey/manual?agent=<agentId>`:
  - the caller must be an admin (`request.ctx.user.role === 'admin'`) and not an agent principal, else `403 FORBIDDEN` "Only admins may remove an agent’s claim.";
  - `agentId` must be a UUID, else `400 VALIDATION_ERROR`;
  - `?actor=` and `?agent=` together → `400 VALIDATION_ERROR`;
  - nothing to remove → `204`.

  The service removes the claim under `agent:<agentId>` and records `manual_revert` with the admin as actor.

- **E5. Audit.** Every `manual_revert` event records `removed_source`, the source of the claim it removed. Event kinds are unchanged.
- **E6. Claim Explorer.** On a row showing an agent's claim, an admin sees **Remove**. It confirms with `window.confirm` (`Remove agent · <name>’s claim on "<property>"?`), like the existing Revert. Others see no action, unchanged.

## Global Constraints

- Run commands from the repo root. Verify before each commit: `pnpm typecheck && pnpm test && pnpm lint && pnpm format:check`. Run `npx prettier --write <files>` on what you touch. After a build or web-ui test run, restore `packages/web-ui/next-env.d.ts` and delete a generated `packages/web-ui/AGENTS.md`.
- Packages consume each other through `dist/`: after changing `@shipit-ai/shared`, run `pnpm --filter @shipit-ai/shared build` before testing core-writer or api-server.
- Neo4j suites (`*.integration.test.ts` needing `NEO4J_TEST_URI`) run in CI only. **Never set `NEO4J_TEST_URI` locally.** Add cases to them where Cypher or stored shape changes; show they typecheck and skip.
- Commits: plain messages, no `Co-Authored-By` or any AI trailer.
- The repository is public: no commit, comment or doc describes a weakness.
- House style for routes: manual guards, `{ error: { code, message } }`.
- Web UI tests: run `axe` on the render `container`; no new UI dependency.

## Review Focus

1. **A re-sync that repeats a value after an agent's edit.** The agent's edit must stand. The connector claim is re-written with a newer `ingested_at`, but `value_since` keeps the older time. → Task 1 (`keeps when a value was first seen while a re-sync repeats it`), Task 2 (`lets an agent's edit stand over a connector value re-written after it but unchanged`).
2. **A whole-node re-write caused by another property.** Unchanged properties keep their `value_since`. → Task 1 (`keeps value_since of an unchanged property when another property changes`).
3. **A connector claim stored before this change**, with no `value_since`, counts from `ingested_at`. → Task 2 (`counts a connector claim without value_since from when it was ingested`).
4. **Two agents on one property**, one current and one older than a connector change: only the current one stands. → Task 2 (`sets aside only the agent claims older than the connector's change`).
5. **An admin removes an agent's claim while a person's claim wins.** The person's value stays, and the event records the removed source. → Task 3 (`removes an agent's claim for an admin and records what it removed`).

---

### Task 1: core-writer remembers when a connector value changed

**Files:**

- Modify: `packages/shared/src/types/claims.ts` (`PropertyClaim.value_since?: string`, with a one-line comment: when this source started asserting this value; set by core-writer's merge)
- Modify: `packages/core-writer/src/claims/resolver.ts` (`mergeClaims`)
- Test: `packages/core-writer/src/__tests__/resolver.test.ts`

**Interfaces:**

- Produces: `PropertyClaim.value_since?: string` (ISO 8601), set per E1 on every claim that `ClaimResolver.resolve` merges in.

- [ ] **Step 1: Write the failing tests** in `resolver.test.ts`:

```ts
it('gives a new connector claim the time it was ingested as value_since', …);
it('keeps when a value was first seen while a re-sync repeats it', …);
// existing claim value 'a', value_since T0, ingested T1; incoming 'a' at T2 → value_since T0, ingested_at T2
it('starts value_since again when the value changes', …); // incoming 'b' at T2 → value_since T2
it('seeds value_since from a stored claim that has none', …); // existing 'a' ingested T1, no value_since; incoming 'a' at T2 → T1
it('keeps value_since of an unchanged property when another property changes', …);
it('compares structured values by content', …); // { x: 1, y: [2] } repeated → kept
it('leaves people’s and agents’ claims as they are', …); // existing manual:/agent: claims pass through without value_since
```

- [ ] **Step 2: Run them to see them fail.** `pnpm --filter @shipit-ai/core-writer exec vitest run src/__tests__/resolver.test.ts`. Expected: FAIL (`value_since` undefined).
- [ ] **Step 3: Implement** E1 in `mergeClaims`. Rebuild `@shipit-ai/shared` first.
- [ ] **Step 4: Run again**, then `pnpm --filter @shipit-ai/core-writer test`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "core-writer: remember when a connector's value last changed"`

---

### Task 2: An agent's edit stands until the connector's value changes

**Files:**

- Modify: `packages/shared/src/config/source-reliability.ts` (`resolutionCandidates`, and its doc comment)
- Test: `packages/shared/src/__tests__/manual-override.test.ts`, `packages/core-writer/src/__tests__/strategies.test.ts`, `packages/api-server/src/__tests__/services/manual-edit-service.test.ts` (read path through `pickByStrategy`)

**Interfaces:**

- Consumes: `PropertyClaim.value_since` (Task 1).
- Produces: `resolutionCandidates(claims: PropertyClaim[]): PropertyClaim[]` per E2. Signature unchanged; both callers unchanged.

- [ ] **Step 1: Write the failing tests.**
  - shared, table-driven over `MANUAL_OVERRIDE_FIRST`, `HIGHEST_CONFIDENCE` (connector at 0.95), `LATEST_TIMESTAMP` and `AUTHORITATIVE_ORDER`:

```ts
it('lets an agent’s edit stand over older connector data under every strategy', …);
it('lets an agent’s edit stand over a connector value re-written after it but unchanged', …);
// connector ingested_at after the agent's, value_since before it
it('lets connector data that changed after an agent’s edit win under every strategy', …);
it('counts a connector claim without value_since from when it was ingested', …);
it('sets aside only the agent claims older than the connector’s change', …);
it('still lets a person’s claim win over an agent’s and a connector’s', …);
it('resolves as before when no agent claim exists', …);
```

- core-writer `strategies.test.ts` and api-server `manual-edit-service.test.ts`: one case each, `newer connector data wins over an agent’s edit` and `an agent’s edit wins over older connector data`, so both callers are pinned.
- [ ] **Step 2: Run them to see them fail.** `pnpm --filter @shipit-ai/shared exec vitest run src/__tests__/manual-override.test.ts`, then the two caller files. Expected: FAIL on the new cases.
- [ ] **Step 3: Implement** E2. Update the function's doc comment to state the rule.
- [ ] **Step 4: Run again**, then the shared, core-writer and api-server unit suites. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "claims: an agent's edit stands until the connector's value changes"`

---

### Task 3: An admin removes an agent's claim

**Files:**

- Modify: `packages/api-server/src/routes/claims.ts` (the `DELETE /:entityId/:propertyKey/manual` handler), `packages/api-server/src/services/manual-edit-service.ts` (`RevertManualClaimInput.targetAgentId?: string`; `recordEvent` writes `removed_source`), `packages/web-ui/src/lib/api.ts` (`removeAgentClaim`), `packages/web-ui/src/components/claims/claim-list.tsx`
- Test: `packages/api-server/src/__tests__/routes/claims-agent.test.ts`, `packages/api-server/src/__tests__/services/manual-edit-service.test.ts`, `packages/api-server/src/__tests__/services/manual-edit.integration.test.ts` (CI only), `packages/web-ui/src/components/claims/claim-list.test.tsx`

**Interfaces:**

- Produces:
  - `RevertManualClaimInput.targetAgentId?: string`, which removes `agent:<targetAgentId>`;
  - the `GraphEditEvent` property `removed_source` on `manual_revert`;
  - in the web UI, `removeAgentClaim(entityId: string, propertyKey: string, agentId: string): Promise<void>`, which calls `DELETE …/manual?agent=<agentId>`.

- [ ] **Step 1: Write the failing tests.**

```ts
// route
it('lets an admin remove an agent’s claim', …);               // 200, service got targetAgentId
it('refuses a non-admin who asks to remove an agent’s claim', …); // 403 FORBIDDEN, nothing removed
it('refuses an agent principal that asks to remove an agent’s claim', …); // 403
it('refuses an agent id that is not a UUID', …);               // 400 VALIDATION_ERROR
it('refuses actor and agent together', …);                     // 400 VALIDATION_ERROR
it('answers 204 when the agent has no claim there', …);
// service (unit) and Neo4j (CI)
it('removes an agent’s claim for an admin and records what it removed', …);
// a person's claim on the same property stays and still wins; event actor = admin, removed_source = 'agent:<id>'
it('records the removed source on every revert', …);           // a person's own revert → removed_source 'manual:<email>'
// web UI
it('lets an admin remove an agent’s claim', …);                // confirm, then removeAgentClaim(entity, key, agentId)
it('offers no removal of an agent’s claim to a non-admin', …); // replaces 'offers no revert on an agent’s claim'
it('has no accessibility violations', …);
```

- [ ] **Step 2: Run them to see them fail.** The api-server and web-ui files. Expected: FAIL.
- [ ] **Step 3: Implement** E4, E5, E6. The Remove button sits on the agent claim's row. Its accessible name says whose claim it removes.
- [ ] **Step 4: Run again**, then the api-server and web-ui suites. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "claims: an admin can remove an agent's claim"`

---

### Task 4: Docs say what the owner decided

**Files:**

- Modify: `docs/superpowers/specs/2026-10-01-ai-agents-and-workflows-design.md`
- Modify: `docs/api-reference.md` (the agent-claim paragraph; `?agent=` on the revert route; `removed_source`)

- [ ] **Step 1: Write.**
  - **§Tool sources "Graph, write":** replace "and an agent's wins over connectors" with: an agent's claim wins over connector data that has not changed since the agent's edit, and loses to connector data that changed after it.
  - **"As built in Milestone 3a":** correct the D9 and R9 bullets, keep R12, and add a dated bullet, "Owner decisions of 2026-12-30", stating E1–E6 briefly.
  - Run `npx prettier --write` on both files.
- [ ] **Step 2: Run** `pnpm format:check`. Expected: PASS.
- [ ] **Step 3: Commit** `git commit -m "docs: agent claims yield to changed connector data; admins can remove them"`
