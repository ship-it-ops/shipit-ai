---
type: decision
status: active
created: 2026-05-24
updated: 2026-12-03
author: claude-opus-4-7
tags: [security, dependabot, pnpm, supply-chain]
importance: core
---

# Resolve Dependabot advisories with `pnpm.overrides` + direct dep bumps; defer Fastify v4→v5 migration

## Context

GitHub reported 43 open Dependabot alerts on the `integrations` branch (10 high, 30 medium, 3 low). The alerts spanned 4 directly-declared packages (`turbo`, `yaml`, `postcss`, `fastify`) and a long tail of transitives — most arriving through `@modelcontextprotocol/sdk` (hono, express, @hono/node-server, fast-uri via ajv), through `vitest` (vite, picomatch), or through deep utility chains (flatted, brace-expansion, path-to-regexp, qs, ip-address). `pnpm audit` surfaced two additional ones not yet flagged by Dependabot (`ws` via `@kubernetes/client-node`, `uuid` via `bullmq`).

The remediation needs to (a) close the alerts without breaking the dev-server pipeline (api-server + core-writer + mcp-server + web-ui), (b) keep the change reviewable in a single PR, and (c) avoid major framework migrations that would balloon scope.

## Decision

Three-layer strategy, applied in a single PR:

1. **Bump direct deps in each `package.json`** for advisories where the project declares the vulnerable package directly. Done for `turbo` (root), `yaml` (api-server, shared, web-ui), `postcss` (web-ui), and `@modelcontextprotocol/sdk` (mcp-server).
2. **Use `pnpm.overrides` in the root `package.json`** to force-upgrade every other vulnerable transitive to a patched version. For packages with parallel vulnerable major lines (e.g. `brace-expansion` v1 and v5 both have separate advisories), use the `name@range` key form so each line gets its own patched minimum.
3. **Defer Fastify v4 → v5 migration.** All 6 Fastify advisories patch in the v5 line only; no v4 backport has been shipped. The advisories' `vulnerable_version_range` strings (`< 5.7.2`, `<= 5.8.2`) mechanically include our `4.29.1`, but the GHSA descriptions reference v5-specific code paths (`reply.send(ReadableStream)`, the `trustProxy` getter behavior introduced in v5, the v5 schema-validation pipeline). Upstream's signal — no v4 patch — is that v4 is not affected. We dismiss the 6 Fastify Dependabot alerts as "not applicable: Fastify v4 line, upstream issued no v4 backport".

> **Superseded 2026-05-26 by [fastify-v5-migration](fastify-v5-migration.md).** The dismissal step was never executed. On the follow-up `fix-vulns` branch we actually performed the v4→v5 migration; turned out to be a 4-line `package.json` change (fastify + 3 plugins) with no source edits. Layers 1 and 2 of this decision remain in effect.

## Alternatives Considered

- **Pin every vulnerable transitive at the parent level by bumping the parent.** Rejected for most transitives: walking the parent chain for 30+ alerts would force majors on `vitest`, `secretlint`, etc. — much larger scope and more breakage risk than a single overrides block. We did bump `@modelcontextprotocol/sdk` to `^1.29.0` because that's a clean minor and pulled in fixed `hono`/`express-rate-limit`/`ajv` ranges; the overrides are then the safety net for whatever didn't land naturally.
- **Migrate Fastify to v5 now.** Rejected (this PR). v5 removed the implicit Content-Type body parser fallback, tightened schema validation, and renamed several route options. The api-server routes (`packages/api-server/src/routes/*.ts`) use `request.body`, ETag `If-Match` plumbing, and HTML `reply.type('text/html').send(...)` from the manifest endpoints — all of which need re-validation under v5. Worth its own scoped PR with route-by-route review.
- **Use `npm audit fix` / `pnpm audit fix`.** Rejected: pnpm doesn't have a true `audit fix`, and the equivalent in npm would walk the tree heuristically and frequently downgrades transitives in surprising ways. Explicit overrides are more auditable.

## Consequences

- The root `package.json` now carries an `"overrides"` block under `pnpm.*`. New direct deps that conflict with an override will fail `pnpm install` loudly — operators see the override and choose to either drop it or align the new dep with it. Drop an override once a parent bump covers the same transitive (anti-bloat).
- `brace-expansion` overrides use the `name@majorRange` form (`brace-expansion@1`, `brace-expansion@5`) because v1 and v5 have separate advisory ranges with separate patched minimums. Forcing all to one major would break callers pinned to the other.
- The 3 remaining `pnpm audit` advisories are all Fastify v5-only. Dismiss the 6 corresponding Dependabot alerts (#1, #2, #3, #12, #13, #24) with rationale "not applicable: on Fastify 4.x line, upstream issued no v4 patch — vulnerable code paths cited in the GHSAs are v5-specific."
- Reading `pnpm-lock.yaml` will show new override-metadata pseudo-entries (`brace-expansion@1: ^1.1.13`, etc.) above the resolved versions. These are markers pnpm leaves to record which overrides applied; they aren't installable packages.
- All 352 baseline tests still pass; the live api-server + core-writer pipeline still sync GitHub entities end-to-end with `status: success, entitiesSynced: 29`.

## Revisit Triggers

- **A new Fastify v5 patch lands AND we want the v5 features (improved schema, Web Streams response support).** Open a follow-up PR for the v4→v5 migration; remove the Dependabot dismissals once on v5.
- **MCP SDK bumps a transitive across a major** that the override pins below. Either bump the override or relax to the new range. Same for vite / picomatch / hono.
- **`pnpm audit` regularly surfaces non-Dependabot CVEs** (today: `ws` and `uuid`). Run `pnpm audit --json` quarterly alongside Dependabot rescans and add overrides as new advisories drop.
- **The override list grows past ~15 entries.** That's a smell — it usually means a parent (often vitest or an internal `@ship-it-ui/*` package) is stuck on a stale transitive. Bump the parent instead.

## Critical files touched

- `package.json` (root) — turbo bump, new `pnpm.overrides` block (16 entries).
- `packages/api-server/package.json` — `yaml: ^2.8.3`.
- `packages/shared/package.json` — `yaml: ^2.8.3`.
- `packages/web-ui/package.json` — `yaml: ^2.8.3`, `postcss: ^8.5.10`.
- `packages/mcp-server/package.json` — `@modelcontextprotocol/sdk: ^1.29.0`.
- `pnpm-lock.yaml` — regenerated by `pnpm install`.

## Verification

- `pnpm turbo typecheck` → 14/14 green.
- `pnpm turbo test` → 14/14 green (352-test baseline preserved).
- `pnpm audit` → 3 remaining advisories, all Fastify v5-only (intentionally deferred).
- Live `curl http://localhost:3001/api/health` → 200, uptime fresh.
- Live `POST /api/connectors/github-ship-it-ops/sync` → `status: success, entitiesSynced: 29, errors: []`.

## Update 2026-06-07 — second aggregation round (`dependabot-prs` branch)

Dependabot opened 14 fresh PRs after the auth/RBAC merge (PR #48). Aggregated 8 of them into one commit on local branch `dependabot-prs` (commit `3eac41b`); deferred 4 — not for risk reasons, for **real upstream blockers** that need their own scoped PRs to fix.

### Aggregated (auto-close on next rescan after push)

- **#37** docker/build-push-action v6 → v7 (CI workflow file only).
- **#38** dev-dependencies group: lint-staged 17.0.7, tsx 4.22.4, turbo 2.9.16, eslint-config-next 16.2.7, axe-core 4.12.0.
- **#39** production-patches group: bullmq 5.77.7, next 16.2.7, react/react-dom 19.2.7, zustand 5.0.14, seven @ship-it-ui/\* internal-design-system patches.
- **#41** @octokit/auth-app 7 → 8. Verified safe: v8's only documented break is dropping Node 18 (we're on Node 22). The `createAppAuth` strategy we pass to `Octokit({ authStrategy, auth: { appId, privateKey, installationId } })` in `packages/connectors/github/src/auth.ts` is unchanged at the API level.
- **#42** neo4j-driver 5 → 6. Verified by reading the v6 release notes vs. our call sites in `packages/core-writer/src/neo4j/client.ts`, `packages/api-server/src/services/{neo4j-service,cypher-query-service}.ts`, `packages/mcp-server/src/neo4j-client.ts`. The only v5→v6 removal we touch is `verifyConnectivity()` whose return type changed from `ServerInfo` to `void` — and we discard the return value at `core-writer/src/neo4j/client.ts:10`. We already use `session.executeRead/executeWrite` (the v6-replacement APIs); we never call `readTransaction`/`writeTransaction`/`lastBookmark`/`updateStatistics`.
- **#44** lucide-react 1.17.
- **#45** @tanstack/react-query 5.100.

`packages/web-ui/next-env.d.ts` auto-regenerated by Next 16.2.7 (route types path moved from `.next/dev/types/` to `.next/types/`); fine to commit.

### Deferred (each needs its own follow-up PR)

1. **#40 eslint 9 → 10.** `eslint-config-next` pulls in `eslint-plugin-react`, `eslint-plugin-jsx-a11y`, and `eslint-plugin-import`; all three call `scopeManager.addGlobals` which ESLint 10 removed. Reproduces immediately on `pnpm lint`. **Revisit when** those three plugins ship ESLint 10 support (track via `pnpm outdated` against the `next` group).

2. **#46 @vitejs/plugin-react 4 → 6.** Imports `vite/internal`, which is not in vite 7's `exports` map. v6 is built for vite 8. We're on vite 7 (pinned via the root pnpm override block). **Revisit when** we bump vite to 8 — likely needs to land in lockstep with vitest 4 since vitest's vite-peer also bumps.

3. **#43 @types/node 22 → 25 + #34/#35/#36/#47 vitest 3 → 4.** Same root cause — see [pnpm-implicit-types-node-hoisting-breaks-on-vitest-4](../scars/pnpm-implicit-types-node-hoisting-breaks-on-vitest-4.md). The cheap fix is to declare `@types/node` explicitly in the five workspaces that use Node APIs without depending on the root: `packages/{shared,event-bus,core-writer,api-server,mcp-server}/package.json`. Out of scope for a pure dep-bump aggregation. **Revisit by** opening one PR that adds those five `@types/node` devDependencies + bumps both vitest and @types/node together; verify with `pnpm turbo typecheck` after each step.

### Audit posture after this round

`pnpm audit` reports 2 critical advisories (GHSA-5xrq-8626-4rwp) — both on vitest <4.1.0. They only trigger when `vitest --ui` is listening on a port. We never run `--ui` in CI; the dev posture is "don't run `vitest --ui` on an untrusted network." Will close when the vitest 4 follow-up lands.

### Verification (2026-06-07 round)

- `pnpm turbo typecheck` → 14/14.
- `pnpm turbo test --force` → 14/14 (api-server 156 tests, etc.).
- `pnpm turbo build` → 9/9.
- `pnpm turbo lint` → 0 errors (17 pre-existing warnings).

### Critical files touched (this round)

- `.github/workflows/ci.yml` — `docker/build-push-action@v7`.
- `package.json` (root) — lint-staged, neo4j-driver, tsx, turbo.
- `packages/api-server/package.json` — bullmq, neo4j-driver.
- `packages/connectors/github/package.json` — @octokit/auth-app.
- `packages/core-writer/package.json` — neo4j-driver.
- `packages/event-bus/package.json` — bullmq.
- `packages/mcp-server/package.json` — neo4j-driver, tsx.
- `packages/web-ui/package.json` — next, react, react-dom, @tanstack/react-query, zustand, lucide-react, axe-core, eslint-config-next, 7× @ship-it-ui/\*.
- `packages/web-ui/next-env.d.ts` — auto-regenerated.
- `pnpm-lock.yaml`.

## Update 2026-06-14 — third round (on `more-prod-fixes`)

2 open Dependabot security alerts (both **esbuild** `< 0.28.1`, high + low, transitive via
vite/vitest/tsx) plus 6 open version-update PRs. Applied the safe set + the transitive
override directly on `more-prod-fixes` (layers 1+2 of this decision); deferred the same
upstream-blocked majors as the 2026-06-07 round.

### Applied

- **esbuild security (2 alerts):** added `"esbuild": "^0.28.1"` to the root `pnpm.overrides`
  (now 17 entries). `pnpm-lock.yaml` collapses to a single `esbuild@0.28.1`; `pnpm audit` →
  "No known vulnerabilities found".
- **#56 production-patches group:** `ioredis ^5.11.1` (root + api-server + event-bus),
  `next ^16.2.9` (web-ui), and the internal design-system bumps `@ship-it-ui/{ui 0.0.16,
shipit 0.0.17, icons 0.0.12, cytoscape 0.0.16, graph-editor 0.0.11, next 0.0.14}`.
- **#53 dev group:** `@types/react ^19.2.17` (web-ui).
- Also fixed a stale `setup/page.test.tsx` assertion left by the auth-OAuth-App change
  (`66bb8d7`) — it looked for the removed "Create GitHub App" button; now asserts the OAuth
  client id/secret form + mocks `postSetupOAuth`. (The auth commit shipped without running
  web-ui vitest; caught here by `turbo test`.)

### Deferred (unchanged blockers — see 2026-06-07 round + the vitest-4 scar)

- **#40 eslint 9→10**, **#43 @types/node 22→25**, **#46 @vitejs/plugin-react 4→6**,
  **#47 vitest 3→4.** Same real upstream blockers; each needs its own scoped PR. The
  @types/node + vitest-4 pair is the logical next one (declare `@types/node` in the five
  Node-using workspaces, then bump both together).

### Verification (this round)

- `pnpm turbo typecheck` → 14/14; `pnpm turbo test` → 14/14 (web-ui setup test fixed);
  `pnpm turbo build` → 9/9; `pnpm turbo lint` → 0 errors (18 pre-existing warnings);
  `pnpm audit` → clean.

### Critical files touched (this round)

- `package.json` (root) — `ioredis`, new `esbuild` override.
- `packages/api-server/package.json`, `packages/event-bus/package.json` — `ioredis`.
- `packages/web-ui/package.json` — `next`, `@types/react`, 6× `@ship-it-ui/*`.
- `packages/web-ui/src/app/(auth)/setup/page.test.tsx` — OAuth-form assertions.
- `pnpm-lock.yaml`.

## Update 2026-06-20 — fourth round (on `next-release`, pre-PR sweep)

6 open Dependabot version PRs (#40, #43, #46, #47, #70, #71) + 9 open security alerts
(3 high / 6 moderate: vite, undici, hono — all transitive). Applied layers 1+2 directly on
`next-release`; deferred the same four upstream-blocked majors. **`ci.yml` was deliberately NOT
touched** this round so the Claude-Code PR review runs against an unchanged workflow (user
constraint).

### Applied — security overrides (layer 2), `pnpm audit` → clean

- `hono ^4.12.25` (was `^4.12.18`), `undici ^7.28.0` (NEW), `form-data ^4.0.6` (NEW),
  `js-yaml ^4.2.0` (NEW), `@babel/core ^7.29.6` (NEW — surfaced via `@vitejs/plugin-react` only
  after the round), and `vite` bumped to close GHSA-fx2h-pf6j-xcff + GHSA-v6wh-96g9-6wx3.
- **`vite` is pinned EXACT (`"vite": "7.3.5"`, not `^7.3.5`).** With the caret form pnpm refused to
  re-resolve off the cached `7.3.3` (no `7.3.4` exists; the patched line jumps 7.3.3→7.3.5) even
  under `pnpm install --force` / `pnpm update vite -r`. The exact pin forces it. Revisit-trigger: a
  later vitest/vite consumer that needs `vite > 7.3.5` will conflict with the pin — bump the pin then.

### Applied — safe version bumps (layer 1)

- **#70 dev group:** `prettier ^3.8.4`, `turbo ^2.9.18` (root); `tailwindcss ^4.3.1`,
  `@tailwindcss/postcss ^4.3.1`, `eslint-config-next ^16.2.9`, `axe-core ^4.12.1` (web-ui).
- **#71 production-patches:** `bullmq ^5.78.1` (api-server + event-bus). The PR's `@ship-it-ui/*` and
  `next` bumps were already EXCEEDED on `next-release` (local DS upgrade), so they were skipped (no
  downgrade); #71 effectively reduces to bullmq.

### Deferred — same real upstream/toolchain blockers (each needs its own scoped PR)

- **#40 eslint 9→10:** STILL blocked — empirically reproduced `TypeError: scopeManager.addGlobals is
not a function`. `eslint-config-next@16.2.9` pulls `eslint-plugin-import@2.32.0` whose peer caps at
  `eslint ^9`. Revisit when eslint-plugin-import ships eslint-10 support.
- **#43 @types/node 22→25 + #47 vitest 3→4:** STILL blocked, and **the scar's prescribed fix is
  INSUFFICIENT at these versions.** Adding `@types/node` to every Node-API workspace (per
  [pnpm-implicit-types-node-hoisting-breaks-on-vitest-4](../scars/pnpm-implicit-types-node-hoisting-breaks-on-vitest-4.md))
  did NOT restore typecheck under `vitest@4.1.9` + TypeScript `6.0.3` — `shared` still failed with
  `Cannot find namespace 'NodeJS'` / `Cannot find name 'node:fs'` in both src and test files, with
  `@types/node` at BOTH 22 and 25 and correctly symlinked into the workspace. `vitest@3.2.6` is the
  proven-green baseline. **Crucially, vitest itself carries no open advisory** — the vulnerable
  transitive is `vite`, closed independently via the override above — so staying on vitest 3 costs no
  security coverage. Revisit: needs a dedicated investigation into vitest-4's type-resolution under
  pnpm-10 + TS-6 (the 2026-06-07 fix recipe no longer holds).
- **#46 @vitejs/plugin-react 4→6:** STILL blocked — needs vite 8, and we now pin `vite 7.3.5` for the
  security fix. plugin-react 6 is only used by web-ui's vitest config, so it's coupled to the
  vitest-4/vite-8 upgrade above. Revisit alongside #47.

### Verification (this round)

- `pnpm audit` → **No known vulnerabilities found** (all 9 alerts closed via overrides).
- `pnpm turbo typecheck` → 14/14; `pnpm turbo test` → 14/14; `pnpm turbo build` → 9/9;
  `pnpm turbo lint` → 0 errors (18 pre-existing warnings).
- `ci.yml` unchanged; `next-env.d.ts` restored after the build flip.

### Critical files touched (this round)

- `package.json` (root) — prettier, turbo; overrides: hono, vite (exact), +undici, +form-data,
  +js-yaml, +@babel/core.
- `packages/web-ui/package.json` — tailwindcss, @tailwindcss/postcss, eslint-config-next, axe-core.
- `packages/api-server/package.json`, `packages/event-bus/package.json` — bullmq.
- `pnpm-lock.yaml`.

## Update 2026-08-21 — fifth round (`dependabot-round-5`)

9 open Dependabot PRs (oldest 2026-06-01) + 33 `pnpm audit` advisories (17 high / 14
moderate / 2 low — all transitive, accumulated since the June sweep). Applied layers 1+2;
re-tested both long-deferred majors empirically and re-deferred both with fresh evidence.

### Applied — version bumps (layer 1)

- **#107 production-patches (15):** @fastify/session ^11.1.2, openid-client ^6.8.5
  (api-server); react/react-dom ^19.2.8, @tanstack/react-query ^5.101.4, zustand ^5.0.15,
  cytoscape ^3.34.1, @xyflow/react ^12.11.3, 7× @ship-it-ui/\* (web-ui).
- **#106 dev group (16):** secretlint + preset ^13.0.4, @types/node ^26.1.2,
  lint-staged ^17.3.0, prettier ^3.9.6, prettier-plugin-tailwindcss ^0.8.1, tsx ^4.23.10,
  turbo ^2.10.8, vitest ^4.1.10, @types/ioredis-mock ^8.2.8, tailwindcss +
  @tailwindcss/postcss ^4.3.3, eslint-config-next ^16.3.0, @testing-library/user-event
  ^14.6.3, axe-core ^4.13.0.
- **#102 next ^16.2.11** — carries HIGH security fixes (Server-Actions DoS
  GHSA-m99w-x7hq-7vfj, middleware bypass GHSA-6gpp-xcg3-4w24, SSRF GHSA-p9j2-gv94-2wf4).
- **#104 postcss** — override bumped to ^8.5.26 (root + web-ui declared).
- **#84 lucide-react ^1.22.0.**
- **#97/#79 CI:** actions/checkout@v7 + actions/setup-node@v7 in `ci.yml` (12 pins).

**Gotcha — mixed vitest resolutions break jest-dom matcher types.** Bumping only the ROOT
`vitest` to ^4.1.10 left the 8 workspace `vitest: ^4.0.0` declarations locked at 4.1.9 →
two vitest instances in the lockfile → web-ui typecheck failed with `Property
'toBeInTheDocument' does not exist on type 'Assertion<HTMLElement>'` (jest-dom's
`declare module 'vitest'` augmentation merged into the instance web-ui's types didn't
resolve). Fix: `pnpm -r update vitest` to unify the whole workspace on one version
(4.1.11). When bumping vitest, always bump it lockfile-wide.

### Applied — security overrides refresh (layer 2), `pnpm audit` → clean

Stale-minimum refreshes: hono ^4.12.34, @hono/node-server ^1.19.15, fast-uri ^3.1.5,
brace-expansion@1 ^1.1.18 / @5 ^5.0.9, ip-address ^10.3.1, undici ^7.29.0, js-yaml ^4.3.1.
NEW entries (25 total now): brace-expansion@2 ^2.1.4, protobufjs ^7.6.5 (via
@kubernetes/client-node), find-my-way ^9.7.0 (fastify's router — verify api-server tests
after bumping), body-parser ^2.3.0. Override list is at 25 — past the ~15 revisit-trigger
smell; next round should check which entries are obsolete (parent already ships the
patched range) and prune.

### Re-deferred — both majors re-tested empirically this round, still blocked

- **#40 eslint 9→10:** `eslint-config-next@16.3.0` did NOT fix it — reproduced the exact
  same `TypeError: scopeManager.addGlobals is not a function`; it still pulls
  `eslint-plugin-react@7.37.5` whose peer caps at `eslint ^9.7`. Revisit on the next
  eslint-config-next minor: retry `pnpm --filter web-ui lint` after a trial bump.
- **#46 @vitejs/plugin-react 5→6:** still vite-8-only — fails at web-ui test time with
  `ERR_PACKAGE_PATH_NOT_EXPORTED` against our exact-pinned `vite 7.3.5` (pin itself held
  by the GHSA fixes from round 4). Revisit when the security-patched vite line moves to 8.

### Verification (this round)

- `pnpm audit` → No known vulnerabilities found (33 → 0).
- `pnpm turbo typecheck` → 14/14; `test` → 14/14; `build` → 9/9 (all --force);
  `lint` → 0 errors (18 pre-existing warnings, unchanged).

### Critical files touched (this round)

- `package.json` (root) — 9 devDep bumps; overrides: 8 refreshed + 4 new (25 total).
- `packages/web-ui/package.json` — 22 bumps (next, react, DS packages, toolchain).
- `packages/api-server/package.json` — @fastify/session, openid-client, @types/\*.
- `.github/workflows/ci.yml` — checkout@v7, setup-node@v7.
- `pnpm-lock.yaml`.

## Update 2026-09-14 — sixth round (folded into `dependabot-round-5`, PR #108)

Audit before merging #108, three weeks after it was cut. No new Dependabot PRs (the 9 open
ones are all either superseded by #108 or the two deferred majors), but **21 new security
alerts** (#145–#165) opened since 2026-08-21 and `pnpm audit` against the branch lockfile
showed **18 advisories** (2 critical / 8 high / 8 moderate). Enrichment: **0 on CISA KEV**
(catalog 2026.09.14), all EPSS < 0.03 — so tiering came down to CVSS + fix availability.
Applied layers 1+2 directly on the branch; `pnpm audit` → clean.

### Applied — version bumps (layer 1)

- **next ^16.3.5** (web-ui; was ^16.2.11, lockfile had 16.3.2). Closes the two CRITICAL
  RCEs (GHSA-p293-qw3h-jr36 windows-hosted servers, GHSA-2xp9-vwfh-vxw4 AVIF in the image
  optimizer) and, via next's `optionalDependencies`, pulls **sharp 0.35.4** (libheif
  GHSA-rgj7-g3m4-5g8c). `eslint-config-next ^16.3.5` bumped in lockstep (peer `eslint >=9`,
  so the eslint-9 pin is unaffected).
- **fastify ^5.12.4** (api-server; was ^5.8.5). Closes GHSA-3m5p-2c4r-xxw2 (X-Forwarded-\*
  spoofing under trustProxy hop-count) + GHSA-w2qp-rph6-63g4 (schema-coercion bypass), and
  5.12.2's two further advisories that the npm DB had not surfaced yet. Release notes
  5.9→5.12.4 carry no breaking-change mentions; api-server suite green.

### Applied — override refresh (layer 2), still 25 entries

- `hono ^4.13.5` (was ^4.12.34; resolves 4.13.7) — 3 moderates via the MCP SDK.
- `qs ^6.16.0` (was ^6.15.2) — 2 moderates via express/body-parser.
- `js-yaml ^4.3.2` (was ^4.3.1) — dev-only via eslint.
- **`fast-uri` key changed to the scoped form `fast-uri@3: ^3.1.6`** (was global
  `fast-uri: ^3.1.5`). fastify 5.12.4 pulls `fast-json-stringify@7`, which requires
  `fast-uri ^4`; a global `^3.1.6` override would have forced that subtree back onto v3.
  Scoping keeps ajv on 3.1.7 and lets fast-json-stringify take 4.1.4 (no advisory).
  Same `name@major` pattern as the brace-expansion entries.

### Moved WITHOUT overrides (anti-bloat)

`browserslist 4.28.9` (2 highs, build-time only) and `baseline-browser-mapping 2.11.23`
(moderate) were advanced with `pnpm update -r browserslist baseline-browser-mapping` — the
parents' declared ranges already admit the patched versions, so no override entry was
needed. Prefer this over a new override whenever the parent range allows it.

### Not done this round

- **Override prune** (flagged last round; list is still 25). Deliberately skipped to keep
  this a security-only fold-in on an already-open PR — next round.
- **#40 eslint 10 / #46 @vitejs/plugin-react 6** — not re-tested; same blockers assumed.

### Gotcha (recurring)

`next build` rewrites `packages/web-ui/next-env.d.ts` with double-quoted imports, which
fails `prettier --check`. Content is otherwise identical — `git checkout` the file after a
local build rather than committing it (as in round 4).

### Verification (this round)

- `pnpm audit` → No known vulnerabilities found (18 → 0; no new finding in changed subtrees).
- `pnpm install --frozen-lockfile` → lockfile up to date.
- `pnpm turbo typecheck --force` 14/14 · `test --force` 14/14 · `build --force` 9/9 ·
  `lint --force` 0 errors (18 pre-existing warnings) · `pnpm format:check` clean.

### Critical files touched (this round)

- `package.json` (root) — overrides: hono, qs, js-yaml refreshed; `fast-uri` → `fast-uri@3`.
- `packages/web-ui/package.json` — next, eslint-config-next.
- `packages/api-server/package.json` — fastify.
- `pnpm-lock.yaml`.

## Update 2026-09-15 — override prune (25 → 4)

The revisit trigger ("list grows past ~15") had been firing for two rounds. Method: remove
every override except the exact `vite` pin, `pnpm install` (non-frozen) so the lockfile
re-resolves, then compare each package's natural resolution against the override's minimum;
re-add only the ones that regressed. `pnpm audit` was clean at baseline, so this is pure
anti-bloat — no security posture changed.

### Dropped (21) — parents already resolve at or above the patched minimum

hono, @hono/node-server, express-rate-limit, fast-uri@3, flatted, path-to-regexp,
brace-expansion@1/@2/@5, qs, ip-address, yaml, ws, undici, form-data, js-yaml,
@babel/core, protobufjs, find-my-way, body-parser — and **uuid, which had no consumer left
in the tree at all** (bullmq dropped it; the override was dead).

### Kept (4)

| override              | why it still has to stay                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vite: 7.3.5` (exact) | round-4 GHSAs; pnpm won't re-resolve off the cached 7.3.3 with a caret                                                                                                                                                                                                                                                                                                                                    |
| `esbuild: ^0.28.1`    | `vite@7.3.5` declares `esbuild ^0.27.0` → 0.27.7, which `pnpm audit` flags (GHSA-g7r4-m6w7-qqqr)                                                                                                                                                                                                                                                                                                          |
| `picomatch: ^4.0.4`   | without it `micromatch@4.0.8` (via `@next/eslint-plugin-next → fast-glob`) resolves `picomatch@2.3.2`. **Security-obsolete** (2.3.2 IS the patched 2.x; audit does not flag it) — kept only because the global override has forced micromatch across a major onto 4.x since round 1 and dropping it changes a resolution the suite hasn't run against. Drop candidate: remove, or scope to `picomatch@4`. |
| `postcss: ^8.5.26`    | without it `next@16.3.5`'s exact `postcss 8.5.23` pin reappears alongside web-ui's own `^8.5.26`. **Security-obsolete** (8.5.23 is the patched floor for GHSA-fxqj-rqcc-2cmp; audit clean). Drop candidate.                                                                                                                                                                                               |

Side effects worth knowing: esbuild collapsed from two versions (0.28.1 + 0.28.2 and ~25
`@esbuild/*` platform packages) to one — a dedupe win; `yaml` is now split 2.9.0
(lint-staged) / 2.9.1 (workspaces + vite peer), both ≥ 2.8.3, harmless.

Gotcha: `pnpm turbo build` fails in a fresh checkout with no `.env` — `next.config.mjs`
substitutes `${SHIPIT_API_URL}` from `shipit.config.yaml` with no fallback. CI sets
`SHIPIT_API_URL=http://localhost:3001` at workflow level (`turbo.json` lists it under
`build.env`); set it on the command line locally.

### Verification (this round)

`pnpm audit` clean · `pnpm install --frozen-lockfile` up to date · `turbo typecheck --force`
14/14 · `test --force` 14/14 · `build --force` 9/9 · `lint --force` 0 errors (18 pre-existing
warnings) · `format:check` clean.

## Update 2026-09-28 — seventh round (`dependabot-round-7`)

9 open Dependabot PRs, none touched by Dependabot since 2026-08-24. **7 were already fully on
`main` via #108** (#79, #84, #97, #102, #104, #106, and #107 minus its `@types/react*` pair) —
Dependabot had simply never closed them. Close those as superseded. `pnpm audit` on `main`
showed 3 moderates; GitHub listed 0 open security alerts.

### Applied

- **#46 `@vitejs/plugin-react` 5 → 6.1.1 — UNBLOCKED.** It needed vite 8, and `vitest@4.1.11`
  already accepts `vite ^6 || ^7 || ^8`. The `vite` override moved from `7.3.5` to **`8.3.1`
  (exact)**. The caret form (`^8.3.1`) hit the same pnpm stickiness as round 4: pnpm rewrote the
  peer ranges but kept `vite@7.3.5` resolved, even through `pnpm update -r vite`, and printed
  `unmet peer vite@^8.3.1: found 7.3.5`. The exact pin moved it. web-ui is the only
  plugin-react consumer (its `vitest.config.ts`). All 198 web-ui tests pass.
- **`esbuild` override DROPPED (4 → 3).** It existed only because `vite@7.3.5` declared
  `esbuild ^0.27.0`. vite 8 makes esbuild an optional peer (`^0.27 || ^0.28`), and the only
  other consumer, tsx, asks for `~0.28.0`. It now resolves `0.28.2` with no override, and
  audit is clean.
- **`@types/react ^19.2.18`, `@types/react-dom ^19.2.4`** — the #107 residue. These stay on
  the 19.2 line (19.3.0 exists) to match the React 19.2 runtime. The React 19.3 minor is out
  of scope for a Dependabot round.
- **Security, no overrides:** `pnpm update -r undici ip-address` → undici 7.30.0 (via jsdom,
  dev only; GHSA-3wwx-pv8p-q78v) and ip-address 10.7.2 (via
  `@kubernetes/client-node → socks`; GHSA-rpw4-54j3-4h4q, GHSA-2vr4-cq9g-pvrc). The parent
  ranges already allowed both.
- **`pnpm dedupe`** collapsed 3 vitest/vite peer variants into one, and dropped the duplicate
  `tsx@4.22.4`, `@types/node@26.0.1` and `esbuild@0.28.1` entries. It adds nothing new. This is
  the same class of fix as round 5's mixed-vitest jest-dom breakage.

### Re-deferred — #40 eslint 9 → 10, root cause corrected

The earlier rounds blamed the plugins' eslint-9 peer caps. The crash comes from somewhere
else. `eslint-config-next` parses `.js/.mjs` with **Next's bundled Babel parser**
(`next/dist/compiled/babel/eslint-parser`, `dist/parser.js`). Its scope manager has no
`addGlobals`, which eslint 10 calls in `SourceCode.finalize` → `scopeManager.addGlobals is
not a function`. TS files go through typescript-eslint 8.59.3, which does support eslint 10.
Forcing the JS parser to `@typescript-eslint/parser` got past that and hit the second blocker:
`eslint-plugin-react@7.37.5` → `contextOrFilename.getFilename is not a function` (eslint 10
removed `context.getFilename`). **Revisit when BOTH** Next's compiled Babel parser AND
eslint-plugin-react ship eslint-10 support (`eslint-plugin-import@2.32.0` and
`jsx-a11y@6.10.2` still cap at `^9` too). The quickest re-test is
`pnpm --filter @shipit-ai/web-ui add -D eslint@^10 && pnpm --filter @shipit-ai/web-ui lint`.

### New noise (not fixed)

vite 8 warns in the api-server, core-writer, event-bus and web-ui test runs: `Your Vite config
uses features that are unsupported by configLoader: 'native'` (an ESM `vitest.config.ts` in a
package without `"type": "module"`). It is advisory, about a future vite major. Fix it by
renaming to `vitest.config.mts` or setting `VITE_CONFIG_NATIVE_IGNORE_WARNING=true`.

### Verification (this round)

`pnpm audit` clean (3 → 0) · `pnpm install --frozen-lockfile` up to date ·
`turbo typecheck --force` 15/15 · `test --force` 15/15 · `build --force` 9/9 ·
`lint --force` 0 errors (18 pre-existing warnings) · `format:check` clean. The integration
suites (Neo4j/Redis) were NOT run locally because there was no Docker daemon, so CI's
`Integration (Neo4j)` job is their first run under vite 8.

## Update 2026-10-01 — eighth round (`security-round-8`), unblocking a deploy

The infra `build-images` run for `cd9d3c4` (#117) failed its Trivy gate on `build:web-ui`
(1 CRITICAL) and `build:api-server` (3 HIGH) — advisories published after round 7's clean
audit the day before. Local `pnpm audit` agreed: 16 findings (1 critical / 7 high / 7
moderate / 1 low). Layer 1 + `pnpm update -r` only; no override changes (still 3).

### Applied

- **next ^16.3.8** (web-ui; was ^16.3.5) + `eslint-config-next ^16.3.8` in lockstep — closes
  GHSA-vcvr-r3jv-pc5j (CRITICAL, RCE in `next/og` ImageResponse; fixed 16.3.6).
- **fastify ^5.12.5** (api-server) — GHSA-4mh8-r7rc-xpvc (moderate).
- `pnpm update -r @grpc/grpc-js brace-expansion fast-uri` (parents' ranges already allowed
  the patched versions): `@grpc/grpc-js` 1.14.5 (via `@google-cloud/secret-manager →
google-gax`; GHSA-m9gg-hp2v-232j auth bypass, HIGH), `brace-expansion` 1.1.21 / 2.1.7 /
  5.0.12 (three DoS advisories across the three lines), `fast-uri` 3.1.8 / 4.2.1.

### Lesson

The infra Trivy gate runs against a fresher DB than the last local audit — a `main` that was
clean yesterday can fail to build today. Run `pnpm audit` immediately before dispatching
`build-images`, not just at PR time.

### Verification

`pnpm audit` clean (16 → 0) · `pnpm install --frozen-lockfile` up to date · `turbo typecheck
--force` 15/15 · `test --force` 15/15 · `build --force` 9/9 · `lint --force` 0 errors (18
pre-existing warnings) · `format:check` clean.

## Update 2026-10-06 — ninth round (`security-round-9`), after the docs refresh merged

GitHub flagged 4 alerts on `main` when #133 was pushed (1 critical / 2 high / 1 moderate);
`pnpm audit` agreed exactly. Two have patches and two have none. Layer "parent range" only:
`pnpm update -r proxy-addr source-map-js`; no override changes (still 3).

### Applied

- **proxy-addr 2.0.7 → 2.0.8** (via `@modelcontextprotocol/sdk → express`; the mcp-server
  image) — GHSA-jqcg-44mw-7w3h, CRITICAL 9.1: IP spoofing through an IPv4-mapped IPv6 trust
  subnet. Published 2026-10-05, the day before this round.
- **source-map-js 1.2.1 → 1.2.2** (via `postcss`; web-ui build) — GHSA-68fv-2mgg-jv7q, HIGH
  7.5: event-loop DoS through indexed source-map section offsets.

### Left open — no patched version exists, both dev-only

- **braces ≤ 3.0.3** (GHSA-vfj7-8cjw-p6xm, HIGH 7.5, stack exhaustion on deeply nested
  patterns) via `eslint-config-next → @next/eslint-plugin-next → fast-glob → micromatch`. A
  web-ui devDependency; not in any image, so the infra Trivy gate (fixable HIGH/CRITICAL only)
  does not see it. Nothing to bump to; re-run `pnpm audit` next round.
- **sprintf-js ≤ 1.1.3** (GHSA-hp3w-g68c-fv3c, MODERATE 5.3, DoS through unbounded precision
  specifiers) via `ioredis-mock → fengari`. An api-server devDependency used by tests only.

Both Dependabot alerts (#166, #169) can be dismissed as "no patch available, development
dependency" — the owner's call; left open here.

### Verification

`pnpm audit` → 4 → 2 (the two unpatchable dev-only ones) · `pnpm install --frozen-lockfile`
up to date · `turbo typecheck --force` · `test --force` · `build --force` · `lint --force` ·
`format:check` — results recorded in the pull request.

### Refresh 2026-10-21 — same branch, two weeks later

The branch waited two weeks without a PR and the audit grew from 2 to 17 (0 critical / 6
high / 10 moderate / 1 low) with no code change; Dependabot agreed (13 open alerts). Same
layer as above, parent ranges only, plus the one exact pin that is ours. One commit per fix:
`8b90dce`, `a4cd0df`, `4fa8de3`.

- **@modelcontextprotocol/sdk 1.29.0 → 1.32.1** (mcp-server image) — five advisories
  (GHSA-6qxp-vccf-f47h, GHSA-22jm-h49p-29qw, GHSA-46jr-4wx8-v453 high; GHSA-6prh-2h8m-c8cw,
  GHSA-rvq5-wwqv-78pq moderate). The 1.30–1.32 upgrade notes are about the client transports
  and the OAuth providers, neither used here; the server passes a pre-parsed body and builds a
  transport per request, so the SDK's new body and batch limits sit behind our own. Dependabot
  #138 proposed 1.32.0 and was green except Integration, which failed with the known
  "Connection is closed" teardown race (it also failed on `main` at `da862c9`, a docs-only
  push). #138 is redundant once this merges.
- **hono 4.13.7 → 4.13.13** (via the SDK) — GHSA-5r4p-p66f-jhc7, `serveStatic` decoding the
  path twice. 4.13.10 split the runtime adapters into packages; deprecations only.
- **sharp 0.35.4 → 0.35.5** (next's optional dependency, web-ui image) — GHSA-wq5f-xc86-pv6w,
  librsvg, fixed by the `@img/sharp-libvips` 1.3.4 packages. No install script.
- **vite 8.3.1 → 8.3.3** — the root override pin moved (exact, see round 7); seven advisories,
  all dev-server and launch-editor. 8.3.3 is the patched floor; 8.3.4/8.3.5 not taken.
- **vitest 4.1.11 → 4.1.12** (root + 13 manifests) — GHSA-qxg6-89mg-rqv8, GHSA-xp26-3454-mjgp
  in `@vitest/mocker`.

Incidental, within range: rolldown 1.2.15, postcss 8.5.31, chai 6.3.0, @babel/runtime
7.29.10, @types/estree 1.0.9. `@hono/node-server` stays 1.19.17 (the SDK now also accepts
2.x; pnpm kept the locked 1.x). Still open: braces and sprintf-js, as above.

**Lesson (round 8's, again):** a security branch that waits needs a fresh `pnpm audit` right
before its PR, not only before `build-images`.

### Verification (refresh)

`pnpm install --frozen-lockfile` up to date · `turbo typecheck --force` 21/21 ·
`test --force` 21/21 (2,319 passed) · `build --force` 13/13 · `lint --force` 0 errors (18
pre-existing web-ui warnings) · `format:check` clean after restoring the build-flipped
`next-env.d.ts` · `pnpm audit` 17 → 2. The integration suites were not run locally (the dev
containers hold the dev graph); CI's job is their first run.

### Refresh 2026-10-27 — six days later, right before the PR

Re-running `pnpm audit` before opening the PR (the lesson above) found 18 new findings
(2 critical / 4 high / 7 moderate / 5 low) and the two old ones gone: GitHub withdrew the
braces (GHSA-vfj7-8cjw-p6xm) and sprintf-js (GHSA-hp3w-g68c-fv3c) advisories on 10-22 and
10-23, so alerts #166 and #169 closed themselves. Dependabot had 16 open alerts (#167–#183).
Same layer: parent ranges and direct bumps, no override changes (still 3). One commit per
fix, each verified with `turbo typecheck test build` before the next was applied: `c97cf03`,
`73ac4cf`, `c0c9b13`, `1d241ab`, `48e47c5`.

- **next 16.3.8 → 16.4.1**, eslint-config-next in lockstep (web-ui image) —
  GHSA-2464-fhr4-w9xw and GHSA-673q-mjm6-r5xr (critical: RCE through image optimization of
  SVG input and through typed-array `use cache` returns), GHSA-p3m5-59mp-jv5r (high: Server
  Actions DoS), all published 10-22. 16.4.1 is the patched floor; the 16.4.0 minor is
  Turbopack and internal work with no breaking notes; 16.4.2 and 16.4.3 are LTS backports,
  not taken. Re-resolving the subtree also moved typescript-eslint to 8.72.1, @babel/\* to
  7.29.11, browserslist data, postcss 8.5.32 and unrs-resolver 1.12.2 (its postinstall is
  pre-existing and on the build allowlist).
- **zod 4.4.3 → 4.6.7** (4 manifests, every service) — GHSA-mrhx-c7xc-m3w5 (high: memory
  exhaustion on oversized constrained collections; fixed in 4.6.6, and 4.6.7 is a version
  bump with clean provenance after the project's history rewrite). The 4.5/4.6 behaviour
  changes (numeric enum reverse mappings, emoji/base64/email patterns, error-map timing,
  metadata) touch nothing this code uses; the one `z.toJSONSchema()` caller (agent-runner
  graph tools) is under test. MCP SDK and ai SDK peer ranges accept 4.6.x.
- **body-parser 2.3.0 → 2.4.0** (via sdk → express, mcp-server image) — GHSA-27r3-jxmh-p828
  (high: DoS via trailing bytes after a compressed body). express 5.2.1 allows ^2.2.1.
- **undici 7.30.0 → 7.30.1** (via @ai-sdk/provider-utils, agent-runner and knowledge-worker
  images) — GHSA-xjj6-f33q-929c (high), GHSA-4qv8-2p9j-2685 and GHSA-f72v-6w45-q472
  (moderate). The parent allows ^7.29.0; 8.x is outside it and not taken.
- **fastify 5.12.5 → 5.12.7** (spec ^5.12.7, api-server) — GHSA-389g-gv7q-r4x8 (low: header
  validation bypass; fixed in 5.12.6, 5.12.7 is the version bump). **fast-uri 4.2.1 → 4.2.3
  and 3.1.8 → 3.1.9** (via fast-json-stringify and ajv) — four URI-parsing advisories in one
  release. **ip-address 10.7.2 → 10.7.5** (via @kubernetes/client-node → socks) —
  GHSA-rxp7-6hxx-x8q5 (moderate: quadratic zone matching).

**Tooling note:** `pnpm update -r fastify fast-uri ip-address` re-resolved only fastify's
subtree; when a direct dependency is in the list, the transitive names do not move. Run each
transitive update as its own `pnpm update -r <name>` (as body-parser and undici were).

**Lesson, third time:** the branch's own history is the argument. 4 findings on 10-06, 17 on
10-21, 18 on 10-27, all from the database moving under an unchanged tree. Open the PR the
same day the round is verified.

### Verification (refresh 2)

Per fix: `turbo typecheck test build` 39/39, 2,319 tests passed, on each of the five commits.
Final tree: `pnpm install --frozen-lockfile` up to date · `turbo lint` 0 errors (18
pre-existing web-ui warnings) · `format:check` clean · `pnpm audit` → No known
vulnerabilities found (18 → 0). Integration suites not run locally (the dev containers hold
the dev graph); CI's job is their first run. Draft PR opened the same day.

## Update 2026-10-28 — tenth round (`security-round-10`), caught by the pre-build audit

Round 9 merged as `22fe475` (#141) at 06:54. The audit on that exact commit, run before
dispatching `build-images` (the 10-01 rule), was not clean: one moderate, qs 6.16.0
(GHSA-6pq8-jhm2-2vcw, CVSS 5.3: `qs.stringify` with `arrayFormat: 'comma'` throws on an
element whose own `toString` is not callable), published 10-27 at 19:10 — nine hours after
the branch's last clean audit and twelve before the merge. Dependabot alert #184, the only
open alert on `main` after the merge (16 before it).

### Applied

- **qs 6.16.0 → 6.17.0** (via @modelcontextprotocol/sdk → express, mcp-server image) —
  `pnpm update -r qs`; express 5.2.1 allows ^6.14.0, no override. The fix is in 6.16.1
  (10-14); 6.17.0 (10-27) adds a WHATWG `stringify` format and parse fixes (own `__proto__`
  key kept as data, case-insensitive percent-encoded dots, lone surrogates), no install
  scripts. The tree already carried 6.17.0 under body-parser since round 9, so the update
  collapses the two copies into one and adds no new code to the image. Not a live path
  either way: mcp-server does not mount the SDK's express router, and Express 5's default
  query parser is `simple`, not qs.

### Decision: build 22fe475 first, round 10 behind it

The image gate is Trivy HIGH/CRITICAL; a moderate does not fail it, and round 9 carries two
criticals in next that were waiting on this deploy. So `build-images` ran on 22fe475 as
planned and round 10 follows as its own PR. The "not clean → round first" rule stays as
written for HIGH/CRITICAL findings, which are the ones that would fail the build. 22fe475
was built as `sha-22fe475` and deployed to the demo cluster the same morning (`/api/health`
200); round 10 is #142.

### Verification

`pnpm install --frozen-lockfile` up to date · `turbo typecheck test build` 39/39 (12 re-run,
27 cache hits; 2,319 tests passed) · `pnpm audit` → No known vulnerabilities found (1 → 0).

**Lesson, fourth time, different shape:** the gap was twenty hours, not two weeks, and an
advisory still landed inside it. Same-day PRs shorten the window; the audit on the exact SHA
right before the build is what closes it. Keep both.

## Update 2026-11-02 — eleventh round (`security-round-11`), four days after round 10

Round 10 merged as `12b2635` (#142) on 10-28 and was built the same minute (`sha-12b2635`,
infra build run 40706930664) but not deployed; the deploy went out at the start of this round
(infra deploy run 41583754595, 2026-11-03 05:24 UTC, `/api/health` 200, `/` → 307). The audit
on `12b2635` on 11-01 found three moderates, all transitive, all published after round 10's
merge, and Dependabot had opened no alert for any of them (still none on 11-02): the advisory
database `pnpm audit` reads runs days ahead of Dependabot's.

| Package           | Was           | Now    | Advisory (class)                                                                                                                                                                                                                                     | Where                                                                             | How                                                            |
| ----------------- | ------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| @hono/node-server | 1.19.17       | 2.1.6  | GHSA-rmxm-3fg6-px4f — moderate, `serveStatic` decodes the path twice and skips middleware on static prefixes (10-28); 2.1.6 also closes GHSA-jpvv-r467-5p4w (a backslash in the request path parsed as `/`, 11-02) and two `upgradeWebSocket` issues | mcp-server image (MCP SDK → `getRequestListener`)                                 | override `@hono/node-server: ^2.1.6`                           |
| glob              | 10.5.0        | 14.0.3 | GHSA-3g3m-2fjr-6pw4 — moderate, an aborted async walk keeps reading directories (10-30)                                                                                                                                                              | api-server image (secret-manager → google-gax → rimraf)                           | scoped override `glob@10: ^14.0.2`                             |
| minimatch         | 9.0.9, 10.2.6 | 11.0.4 | GHSA-g3hv-75wg-m249 — moderate, pattern amplification in `firstPhasePreProcess` at optimization level 2 (10-30)                                                                                                                                      | 9.0.9 under glob (api-server image); 10.2.6 under typescript-estree (web-ui lint) | 9 leaves with glob 14; scoped override `minimatch@10: ^11.0.1` |

### Applied

- **@hono/node-server 1.19.17 → 2.1.6.** The SDK (1.32.1) declares `^1.19.9 || ^2.0.5`, so
  `pnpm update -r @hono/node-server` takes 2.1.6 on its own, but it also re-resolved rolldown
  1.2.15 → 1.2.16 with fourteen native bindings (vite's subtree, nothing to do with the fix; see
  the tooling note). An override plus `pnpm install --lockfile-only` moved only hono. The v2
  release note says the public API is unchanged (the major is a throughput rewrite), and the SDK
  uses one export, `getRequestListener`. GHSA-rmxm is not a live path: nothing here mounts
  `serveStatic`. GHSA-jpvv (every request) is: mcp-server's HTTP transport runs through that
  listener. Its access control is the bearer token in-app, not a path rule at the proxy, so the
  bypass had nothing to bypass; the fix is the same bump. No install scripts; engines `>=20`.
- **glob 10.5.0 → 14.0.3, scoped to `glob@10`.** The only requester is rimraf 5.0.10 (`^10.3.7`),
  a declared dependency of google-gax 5 and gaxios 7 that neither package's code references:
  rimraf never loads in the api-server image, so a cross-major override cannot change runtime
  behaviour, only the install. rimraf calls `glob()` and `globSync()`, whose signatures are the
  same in 14; the 14 changelog's breaking changes sit in `Pattern`/`Processor` internals, the
  `walk()` return type and `ignore` anchoring, none of which rimraf touches. glob 14 drops its
  CLI, so jackspeak, @isaacs/cliui, foreground-child, string-width and their kin leave the tree,
  and it brings minimatch 11 in place of 9. Scoped rather than global so a future requester of
  glob 11–13 (also in the advisory range) fails the audit visibly instead of being forced across
  majors in silence.
- **minimatch 10.2.6 → 11.0.4, scoped to `minimatch@10`.** Requester: @typescript-eslint/
  typescript-estree 8.72.1 (`^10.2.2`), one `minimatch()` call for the project service's
  `allowDefaultProject` globs. The 11.0 changelog removes `makeRe`, `AST`, `debug` and the
  `matchOne`/`slashSplit` methods and tightens trailing-slash matching; that call is unaffected,
  and `turbo lint --force` reports the same 18 warnings and 0 errors as before. Engines
  `20 || >=22`.

### Not fixed: minimatch 3.1.5 under eslint 9, the one moderate `pnpm audit` still reports

eslint 9.39.5 and its plugins (@eslint/config-array, @eslint/eslintrc, eslint-plugin-import,
eslint-plugin-react) require `minimatch ^3.1.x`; eslint-plugin-react calls the v3 default export
as a function, which v5+ no longer is, so an override to 11 breaks lint. There is no patched 3.x.
The advisory's code (`firstPhasePreProcess`, `optimizationLevel`) does not exist in 3.1.5 (its
only `globParts` is a plain field), so the `<11.0.1` range is over-broad for v3; the package is
dev-only, in no image, and the only patterns it sees are our own lint configuration. Accepted as
a residual and deliberately not hidden with `auditConfig.ignoreGhsas`, so it stays visible. It
clears when eslint 10 lands (its range is `^10.2.5`, which the `minimatch@10` override then lifts
to 11) or if a 3.x backport appears. Until then "audit clean" means "the one known residual".

### Tooling note

`pnpm update -r <name>`, and `pnpm update <name> --filter <project>`, now re-resolve rolldown
and its bindings on every run: vite 8.3.3's `rolldown` range has moved since 10-28. For a fix
that must stay attributable, add the override, run `pnpm install --lockfile-only`, and diff the
lockfile's version lines before installing. Keep `pnpm update` for the case where the drift is
inside the updated package's own subtree.

### Verification

Per fix: `pnpm install --frozen-lockfile` up to date · `turbo typecheck test build` 39/39 ·
`pnpm audit` 5 → 4 → 2 → 1. Final tree: `turbo lint --force` 0 errors (18 pre-existing web-ui
warnings) · `format:check` clean · audit → the one residual above. Integration suites not run
locally (the dev containers hold the dev graph); CI's job is their first run. Draft PR opened the
same day.

**Lesson, fifth time:** four days, three advisories, zero Dependabot alerts. The local audit on
the exact SHA is the signal; Dependabot is the lagging confirmation.

### Follow-up, advised and not applied

Dependabot #122 (@google-cloud/secret-manager 6.1.3 → 7.1.1) would remove the rimraf → glob →
minimatch chain from the api-server image outright: google-gax 6 no longer depends on rimraf, and
the 7.0.0 changelog's only breaking change is Node ≥ 22, which every image and CI job already
runs. It is a major on the boot-time GSM path with no live test short of a deploy, so it is the
owner's call; taking it retires the `glob@10` override.

## Update 2026-12-03 — round 11 extended on the same branch, a month later

PR #150 sat as a draft for a month. By 12-02 the audit on its head had gone from the one
residual to 18 findings (1 critical, 2 high, 14 moderate, 1 low), so the new fixes were folded
into the branch instead of merging it stale and opening a round 12. Dependabot had alerts for
next, hono and @hono/node-server only; cross-spawn, ws, glob and minimatch came from the audit.

| Package     | Was     | Now     | Advisories                                                   | How                                                                  |
| ----------- | ------- | ------- | ------------------------------------------------------------ | -------------------------------------------------------------------- |
| next        | 16.4.1  | 16.4.6  | seven moderates, all patched in 16.4.5                       | direct bump in web-ui (`^16.4.6`)                                    |
| hono        | 4.13.13 | 4.13.23 | four moderates and a low, patched in 4.13.16                 | lockfile only, inside the MCP SDK's range                            |
| cross-spawn | 7.0.6   | 7.1.2   | GHSA-ghv9-86vm-4v8m — critical, Windows batch-file spawning  | lockfile only, inside `^7`                                           |
| ws          | 8.21.0  | 8.23.1  | GHSA-37g9-w4hg-h9qr — high                                   | lockfile only, inside @kubernetes/client-node's range                |
| glob        | 14.0.3  | 14.0.7  | GHSA-qxr8-q827-836c — moderate                               | `glob@10` floor raised to `^14.0.6`                                  |
| minimatch   | 11.0.4  | 11.0.10 | GHSA-cf2h-pxjq-68xw (high) and two moderates, patched 11.0.8 | `minimatch@10` floor raised to `^11.0.8`; `minimatch@11` floor added |

- **next 16.4.6, not 16.5.0.** 16.5.0 was published the day of the fix; 16.4.6 was three weeks
  old. `eslint-config-next` was left at its locked version.
- **In-range transitives without a standing override.** For hono, cross-spawn and ws: add an
  exact override, `pnpm install --lockfile-only`, remove the override, `--lockfile-only` again.
  The lockfile keeps the pinned versions because they satisfy the requesters' ranges, nothing
  else moves (rolldown included), and the override list does not grow. This replaces
  `pnpm update` for this case.
- **cross-spawn 7.1.x was three releases in one day** on a package that spawns processes, so the
  7.0.6 and 7.1.2 tarballs were diffed before pinning: same publisher, same three dependencies,
  no install scripts, and the code change is confined to Windows `cmd.exe` escaping in
  `lib/parse.js` and `lib/util/escape.js`. Nothing here runs it on Windows; fixed anyway.
- **`--config.minimumReleaseAge` is too slow to use casually.** One `--lockfile-only` run with
  it re-fetched full metadata for the whole tree (and sat through registry timeouts). Check
  publish dates with `npm view <pkg> time` and pin instead.
- **The minimatch 3.1.5 residual is gone from the audit.** `pnpm audit` no longer reports it
  (the advisory's range no longer covers 3.x), so "audit clean" means zero again.
- No new package has an install script. minimatch 11.0.10 brings
  `@isaacs/nonrecursive-glob-match` 1.0.3 → 1.1.0.

Verification, on the final tree only (the three commits were not verified one by one this time):
`pnpm install --frozen-lockfile` · `pnpm audit` → no known vulnerabilities · `turbo typecheck
test build --force` 39/39 · `turbo lint --force` 0 errors, the same 18 warnings · `format:check`
clean. The first unforced turbo run failed `web-ui#typecheck` while `web-ui#build` ran beside
it; the error text was not captured, `tsc --noEmit` alone passed, and two further full runs
(one forced) passed, so it is recorded as an unexplained one-off, not a known cause.
Integration suites: CI only, as before.

Still advised and not applied: Dependabot #146 (secret-manager 7) would retire the glob and
minimatch overrides; #148 (@kubernetes/client-node 2) was not checked against the ws path.

## Related

- [github-connector-architecture-v1](github-connector-architecture-v1.md)
- [core-writer-runs-as-its-own-process](core-writer-runs-as-its-own-process.md)
- [bullmq-5-forbids-colons-in-queue-names-and-job-ids](../scars/bullmq-5-forbids-colons-in-queue-names-and-job-ids.md)
- [pnpm-implicit-types-node-hoisting-breaks-on-vitest-4](../scars/pnpm-implicit-types-node-hoisting-breaks-on-vitest-4.md)
