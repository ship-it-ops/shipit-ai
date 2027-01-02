# Agent context

<!-- Generated from the notes' frontmatter by ship-agent-context (`agent_context.py index`).
     Do not edit by hand; if this file conflicts in a merge, regenerate it. -->

## Instructions

- [integrate-through-pull-requests](instructions/integrate-through-pull-requests.md) — Integrate a branch into main only through a pull request: never merge into main locally; the pull request runs its checks and is merged from there.

## Plans

- [admin-portal-settings](plans/admin-portal-settings.md) — Admin Portal Settings hub _(completed)_
- [ai-agents-and-workflows](plans/ai-agents-and-workflows.md) — AI section: user-defined agents, triggers and workflows (deep dive, pre-spec)
- [deployment-runtime-modes](plans/deployment-runtime-modes.md) — Deployment Runtime Modes: `distributed` vs `embedded` _(superseded)_
- [ds-upstream-feedback-widget](plans/ds-upstream-feedback-widget.md) — DS upstream asks for the feedback widget (handoff prompt → ship-it-design)
- [ds-upstream-theming-prompt](plans/ds-upstream-theming-prompt.md) — Handoff prompt for the `ship-it-ops/ship-it-design` repo _(completed)_
- [github-webhook-receiver](plans/github-webhook-receiver.md) — GitHub Webhook Receiver _(completed)_
- [gsm-secret-store-implementation](plans/gsm-secret-store-implementation.md) — GSM secret store + config export — implementation plan (pointer) _(completed)_
- [integration-test-coverage-roadmap](plans/integration-test-coverage-roadmap.md) — Integration-test coverage roadmap _(completed)_
- [integration-tests-wave-cd-handoff](plans/integration-tests-wave-cd-handoff.md) — HANDOFF: finish the integration-test roadmap (Wave C/D + #3) _(completed)_
- [k8s-deployment-architecture](plans/k8s-deployment-architecture.md) — Kubernetes (GKE) Deployment Architecture _(completed)_
- [knowledge-connectors](plans/knowledge-connectors.md) — Knowledge connectors and the knowledge layer (Slack, Confluence, Jira, GitHub text)
- [kubernetes-connector-v1-followups](plans/kubernetes-connector-v1-followups.md) — Kubernetes connector v1 — post-merge follow-ups
- [login-user-as-person-entity](plans/login-user-as-person-entity.md) — Upsert the logged-in user as a Person entity on login _(completed)_
- [manual-edit-write-path](plans/manual-edit-write-path.md) — Manual-edit write path (closes Gap 1 of [[manual-edit-write-path]] open question) _(completed)_
- [mcp-access-stage-2-real-login](plans/mcp-access-stage-2-real-login.md) — MCP Access Stage 2 — real login (remote transport + tokens) _(completed)_
- [pr-74-review-fixes](plans/pr-74-review-fixes.md) — PR #74 review fixes (CodeQL + 3 should-fix + 1 nit) _(completed)_
- [saas-tier-shared-github-app](plans/saas-tier-shared-github-app.md) — Future: hosted SaaS tier with a shared, ship-it-ops-owned GitHub App
- [webhook-cut-b-content-freshness](plans/webhook-cut-b-content-freshness.md) — Webhook Cut B — content-freshness `_event_version` + atomic core-writer freshness guard _(completed)_

## Decisions

- [agent-claims-yield-to-changed-connector-data](decisions/agent-claims-yield-to-changed-connector-data.md) — Agent edits, and people's under LATEST_TIMESTAMP, stand until the winning connector's value changes (value_since), then the connector wins; a person's claim always beats an agent's; admins can remove agent claims
- [agent-context-initialized](decisions/agent-context-initialized.md) — docs/agent/ scaffolded during MCP Access Stage 1
- [agent-platform-v1-foundations](decisions/agent-platform-v1-foundations.md) — Agent platform v1 foundations: Postgres (infra-applied schema), own runtime, Vertex AI, all-in first release
- [api-server-config-persistence-strategy](decisions/api-server-config-persistence-strategy.md) — api-server runtime config persistence: ephemeral emptyDir for v1, Postgres store next
- [auth-oauth-app-separate-from-connector](decisions/auth-oauth-app-separate-from-connector.md) — Login uses a classic OAuth App; the manifest flow is connector-only
- [canonical-id-org-namespacing](decisions/canonical-id-org-namespacing.md) — Org-scope canonical IDs for GitHub-owned entities (Repository, Team, Pipeline)
- [claude-code-plugin-in-monorepo-with-skills](decisions/claude-code-plugin-in-monorepo-with-skills.md) — Claude Code plugin lives in this monorepo and ships skills, not a separate repo or npm CLI
- [connector-apps-gsm-blob-durability](decisions/connector-apps-gsm-blob-durability.md) — Durable per-org connectors via a single GSM `connector-apps` blob
- [connector-run-storage-redis-not-yaml](decisions/connector-run-storage-redis-not-yaml.md) — Connector run history lives in Redis, not `shipit.config.local.yaml`
- [core-writer-runs-as-its-own-process](decisions/core-writer-runs-as-its-own-process.md) — Core-writer runs as its own process and owns the Neo4j-side adapters
- [dependabot-resolution-strategy](decisions/dependabot-resolution-strategy.md) — Resolve Dependabot advisories with `pnpm.overrides` + direct dep bumps; defer Fastify v4→v5 migration
- [etag-optimistic-concurrency-for-editable-config](decisions/etag-optimistic-concurrency-for-editable-config.md) — ETag optimistic concurrency for every UI-editable config surface
- [fastify-v5-migration](decisions/fastify-v5-migration.md) — Migrate api-server from Fastify v4 → v5 to close 6 Dependabot Fastify alerts
- [feedback-widget-service-identity](decisions/feedback-widget-service-identity.md) — In-app feedback widget files issues via a server-held service PAT, not the user's token
- [github-app-manifest-flow](decisions/github-app-manifest-flow.md) — Use GitHub's App manifest flow for one-click App creation
- [github-connector-architecture-v1](decisions/github-connector-architecture-v1.md) — GitHub Connector v1 — auth, multi-org, webhooks, persistence
- [github-installation-picker](decisions/github-installation-picker.md) — Wizard Connect step surfaces the App's installations as a picker
- [gsm-backed-login-allowlist](decisions/gsm-backed-login-allowlist.md) — Login guardrail: GSM-backed email allow-list with admin bypass
- [gsm-secret-store-and-config-export](decisions/gsm-secret-store-and-config-export.md) — GSM-backed SecretStore (boot hydration + writer-side store) and config export
- [hosting-gke-distributed-not-vercel](decisions/hosting-gke-distributed-not-vercel.md) — Host the distributed system on GKE; do not use Vercel/serverless
- [image-build-owned-by-infra-repo](decisions/image-build-owned-by-infra-repo.md) — Image build + publish is owned by the infra repo, not this public app repo
- [knowledge-layer-v1-foundations](decisions/knowledge-layer-v1-foundations.md) — Knowledge layer v1 foundations: indexed Postgres store, curated visibility, reviewed suggestions, four sources
- [kubernetes-connector-v1-design](decisions/kubernetes-connector-v1-design.md) — Kubernetes connector v1: poll-based, both access modes, absence sweep, tiered repo links
- [mcp-token-auth-stage-2a](decisions/mcp-token-auth-stage-2a.md) — MCP server enforces per-user token auth on its HTTP surface (Stage 2a)
- [mcp-tool-metadata-as-pure-data-module](decisions/mcp-tool-metadata-as-pure-data-module.md) — MCP tool descriptions live in metadata.ts, not in each register\* function
- [no-tenant-read-isolation-authenticated-sees-all](decisions/no-tenant-read-isolation-authenticated-sees-all.md) — No tenant read-isolation — an authenticated user sees all orgs, connectors, and entities
- [per-field-confidence-and-verification](decisions/per-field-confidence-and-verification.md) — Per-Field Confidence + Verification (Hybrid Heuristic Model)
- [per-node-source-connector-id](decisions/per-node-source-connector-id.md) — Persist source connector instance on every node and surface it across the UI
- [per-org-github-app-is-default-not-shared](decisions/per-org-github-app-is-default-not-shared.md) — Per-org GitHub App is the wizard default; shared is opt-in and requires a public App
- [per-org-github-app-override](decisions/per-org-github-app-override.md) — Per-org GitHub App override with field-by-field fallback to a shared App
- [raw-cypher-read-only-guard](decisions/raw-cypher-read-only-guard.md) — Caller-written Cypher: one text check, one executor, and what each is trusted for
- [runtime-image-strips-bundled-npm-and-apk-upgrades](decisions/runtime-image-strips-bundled-npm-and-apk-upgrades.md) — Runtime image stages strip the base image's bundled npm CLI and `apk upgrade`
- [setup-mode-first-boot](decisions/setup-mode-first-boot.md) — First-boot SETUP MODE: trigger contract, derivation overlay, restart flip
- [top-level-connectors-config-section](decisions/top-level-connectors-config-section.md) — `connectors:` lives at the root of `shipit.config.yaml`, not under `backend:`
- [webhook-receiver-design](decisions/webhook-receiver-design.md) — GitHub Webhook Receiver — design & operational model

## Patterns

- [connector-runner-injection](patterns/connector-runner-injection.md) — `ConnectorRegistry` holds a `ConnectorRunner`; the scheduler is the production implementation
- [internal-node-label-underscore-prefix](patterns/internal-node-label-underscore-prefix.md) — Internal node labels use a leading underscore and must be excluded from user-facing graph queries
- [live-reference-for-hot-reload](patterns/live-reference-for-hot-reload.md) — Pass live config object references between services so writes propagate without a restart
- [ownership-edge-semantics](patterns/ownership-edge-semantics.md) — Mark ownership-class relationships with `semantics: 'ownership'` in the schema
- [reset-script-must-drain-redis-surfaces](patterns/reset-script-must-drain-redis-surfaces.md) — `pnpm seed:reset` must drain every Redis surface, not just Neo4j

## Investigations

- [apiserver-crashloop-unhandled-bullmq-error-on-oom-redis](investigations/apiserver-crashloop-unhandled-bullmq-error-on-oom-redis.md) — api-server crashlooped at boot on a full Redis — unhandled BullMQ/ioredis 'error' event _(fixed)_
- [backend-images-runtime-module-not-found](investigations/backend-images-runtime-module-not-found.md) — Backend images crashed at runtime: root node_modules copy defeats pnpm resolution _(completed)_
- [bullmq-close-during-connection-setup-unhandled-rejection](investigations/bullmq-close-during-connection-setup-unhandled-rejection.md) — A red Integration job with all agent-runner tests passing and one unhandled "Connection is closed." is BullMQ 5.79.1 closed while a connection was still being set up. RunQueue and RunWorker now wait for set-up first (se…
- [connector-name-double-type-prefix](investigations/connector-name-double-type-prefix.md) — Connector source pill rendered "GitHub · GitHub · ship-it-ops" (double type prefix) _(fixed)_
- [deploy-e30da0f-boot-crash-gsm-read-of-eso-delivered-secrets](investigations/deploy-e30da0f-boot-crash-gsm-read-of-eso-delivered-secrets.md) — `sha-e30da0f` deploy rolled back twice: api-server boot read ESO-delivered secrets from GSM without a grant _(fixed)_
- [first-login-redirect-uri-and-missing-callback-urls](investigations/first-login-redirect-uri-and-missing-callback-urls.md) — First login fails: relative doubled redirect_uri + App born without callback_urls _(completed)_
- [last-synced-frozen-by-idempotency-dedup](investigations/last-synced-frozen-by-idempotency-dedup.md) — Catalog entity "Synced" is frozen (2w ago) while connector "last synced" is fresh (2m ago) _(fixed)_
- [login-loop-secure-cookie-trustproxy](investigations/login-loop-secure-cookie-trustproxy.md) — Login loop: Secure session cookie silently dropped behind TLS-terminating Ingress _(completed)_
- [per-org-manifest-created-app-invisible-confirmation](investigations/per-org-manifest-created-app-invisible-confirmation.md) — Per-org GitHub App created but the wizard looked untouched _(completed)_
- [person-canonical-id-login-case-mismatch](investigations/person-canonical-id-login-case-mismatch.md) — Login email never merges onto connector Person — uppercase-login canonical-ID mismatch _(fixed)_
- [portal-demo-502-node-recreation-neg-drain](investigations/portal-demo-502-node-recreation-neg-drain.md) — portal-demo full 502 — single-node recreation drained the NEGs _(completed)_
- [redis-oom-crashloop-data-appears-gone](investigations/redis-oom-crashloop-data-appears-gone.md) — portal-demo "all data gone / connectors missing" — redis OOMKilled crashloop _(completed)_
- [setup-wizard-manifest-launch-enoent](investigations/setup-wizard-manifest-launch-enoent.md) — Setup wizard step 2 fails: /manifest/launch returns ENOENT 500 _(completed)_
- [sync-runtime-itest-connection-closed-teardown-race](investigations/sync-runtime-itest-connection-closed-teardown-race.md) — CI `Integration (Neo4j)` goes red with 47/47 passing: unhandled `Connection is closed.` from the sync-runtime test's teardown
- [team-ownership-invisible-owns-and-blast-radius](investigations/team-ownership-invisible-owns-and-blast-radius.md) — Team Dashboard shows "0 owns" and team blast radius is empty (GitHub-synced demo) _(fixed)_
- [vertex-model-layer-probe](investigations/vertex-model-layer-probe.md) — Vertex model-layer probe: does the AI SDK Vertex provider support our run loop?
- [vitest-4-migration](investigations/vitest-4-migration.md) — Vitest 3 → 4 migration — every breaking change and its fix _(fixed)_
- [web-ui-dockerfile-three-layered-build-failure](investigations/web-ui-dockerfile-three-layered-build-failure.md) — web-ui Dockerfile: `pnpm: not found` was the first of three stacked bugs _(completed)_
- [webhook-settings-empty-url-and-misleading-setup](investigations/webhook-settings-empty-url-and-misleading-setup.md) — Admin → GitHub Webhooks: blank Receiver URL + "Set up" reports success before anything works _(fixed)_

## Open questions

- [allow-list-secret-not-app-writable](open-questions/allow-list-secret-not-app-writable.md) — Login allow-list secret is not app-writable — needs an infra IAM grant _(answered)_
- [codeowner-edge-out-of-order-ordering](open-questions/codeowner-edge-out-of-order-ordering.md) — Should CODEOWNER (and other) edges get out-of-order overwrite protection?
- [cookie-domain-topology](open-questions/cookie-domain-topology.md) — How do the Vercel web-ui and Fly API share a first-party session cookie? _(answered)_
- [cutb-option-b-rewrite-wave](open-questions/cutb-option-b-rewrite-wave.md) — Cut B: adopt Option B (content-hash dedup key) despite a one-time full re-write wave + mandatory cleanup fix? _(answered)_
- [docs-refresh-2026-10-findings](open-questions/docs-refresh-2026-10-findings.md) — Gaps the 2026-10 documentation audit found — which are intended?
- [manual-edit-write-path](open-questions/manual-edit-write-path.md) — Manual webapp edits: write path not built, and a `manual` source-priority inconsistency _(answered)_
- [neo4j-no-indexes-declared](open-questions/neo4j-no-indexes-declared.md) — Should we add Neo4j indexes (none exist today) before the graph grows?
- [per-app-webhook-secrets](open-questions/per-app-webhook-secrets.md) — How do per-org GitHub Apps carry their own webhook secret without putting it in YAML? _(answered)_
- [redis-dataset-unbounded-growth](open-questions/redis-dataset-unbounded-growth.md) — Why has the portal-demo redis dataset grown to ~246 MB, and how do we bound it? _(answered)_
- [replay-stream-wire-or-cut](open-questions/replay-stream-wire-or-cut.md) — Should the `shipit-event-log` Redis Stream be wired up or cut? _(answered)_
- [tenant-to-source-org-mapping](open-questions/tenant-to-source-org-mapping.md) — How does `RequestContext.org` map to the `_source_org` property on nodes? _(answered)_

## Scars

- [bullmq-5-forbids-colons-in-queue-names-and-job-ids](scars/bullmq-5-forbids-colons-in-queue-names-and-job-ids.md) — if a connector card is stuck on `syncing`/`degraded` with `lastRuns: []` even after restart, the SyncScheduler probably failed to attach silently — check api-server stdout for `SyncScheduler init failed`
- [claude-code-mcp-cwd-field-ignored](scars/claude-code-mcp-cwd-field-ignored.md) — if you write `cwd: ...` in any `.mcp.json` and expect the server to start there, stop — Claude Code ignores that field. Use env vars + absolute paths.
- [compose-from-another-worktree-recreates-dev-containers](scars/compose-from-another-worktree-recreates-dev-containers.md) — if `docker compose up` prints `Container docker-postgres-1 Recreate` when you only wanted to start services, you are running the compose file from a different checkout than the one that created the containers
- [connectorinfo-status-degraded-is-overloaded-as-syncing](scars/connectorinfo-status-degraded-is-overloaded-as-syncing.md) — render ConnectorInfo.status only through CONNECTOR_STATUS (lib/connector-status.ts); never as raw text and never via a local label map
- [cypher-limit-skip-reject-js-number-floats](scars/cypher-limit-skip-reject-js-number-floats.md) — a Cypher LIMIT/SKIP $param fed a plain JS number throws 22N03 'Expected value to be of type INTEGER ... but found N.0' — the driver marshals JS numbers as FLOAT; wrap with neo4j.int()
- [dedup-token-before-failable-side-effect-swallows-retry](scars/dedup-token-before-failable-side-effect-swallows-retry.md) — if you set a dedup/idempotency token BEFORE a side-effecting step that can fail-and-be-retried, release the token on the failure path — or the retry gets deduped and silently lost
- [docker-builder-copies-fixed-package-set](scars/docker-builder-copies-fixed-package-set.md) — a service's Docker build fails in CI with TS6053 'File ... not found' or TS2307 'Cannot find module @shipit-ai/x' while `pnpm turbo build` is green locally — the Dockerfile's builder stage COPYs a fixed package list tha…
- [docker-copy-of-host-artifacts-poisons-image-builds](scars/docker-copy-of-host-artifacts-poisons-image-builds.md) — if a Docker build fails differently locally vs CI, or tsc silently emits nothing, check what COPY drags in from the host: node_modules, dist, *.tsbuildinfo
- [github-app-manifest-is-post-not-get](scars/github-app-manifest-is-post-not-get.md) — if a github.com/.../settings/apps/new page renders without your manifest fields prefilled, you are using `manifest_url=` (which doesn't exist) instead of a POST form with `manifest=<json>` in the body
- [integration-tests-sharing-a-db-must-run-serially](scars/integration-tests-sharing-a-db-must-run-serially.md) — integration tests that pass when run alone but FAIL when run together (against the same real Neo4j/Redis) → vitest is running the files in PARALLEL and they're clobbering each other's data; run with --no-file-parallelis…
- [pnpm-implicit-types-node-hoisting-breaks-on-vitest-4](scars/pnpm-implicit-types-node-hoisting-breaks-on-vitest-4.md) — if pnpm install bumps vitest 3 -> 4 and tsc starts erroring `Cannot find namespace 'NodeJS'` / `Cannot find name 'node:fs'` in workspace packages that DON'T declare @types/node, stop and add @types/node devDep to those…
- [pnpm-install-under-live-next-dev-serves-stale-bundle](scars/pnpm-install-under-live-next-dev-serves-stale-bundle.md) — local web-ui suddenly empty/blank/broken right after a dep change (pnpm install / DS bump) → it's the still-running `next dev` serving a stale bundle against swapped node_modules; restart it BEFORE suspecting data loss
- [redis-memory-limit-below-dataset-oomkills](scars/redis-memory-limit-below-dataset-oomkills.md) — portal-demo shows 'data gone / no connectors' but app+LB are healthy → check `kubectl get pods -n shipit` for redis-0 OOMKilled FIRST
- [tailwind-spacing-screen-key-shadows-h-screen](scars/tailwind-spacing-screen-key-shadows-h-screen.md) — if the app shell (flex h-screen) collapses to ~16px / content area is a blank box under the header, check globals.css @theme inline for a `--spacing-screen` (or any spacing key named after a reserved Tailwind sizing key…
- [web-ui-cannot-import-mcp-server-root](scars/web-ui-cannot-import-mcp-server-root.md) — if a web-ui import surfaces 'chunking context does not support external modules (request: node:fs)', a transitive import from a workspace package root is reaching node-only code — switch to a pure-data subpath. Applies…
