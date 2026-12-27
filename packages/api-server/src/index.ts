import { dirname, isAbsolute, resolve } from 'node:path';
import { Redis } from 'ioredis';
import {
  findConfigPaths,
  loadSecretsRegistry,
  type GitHubConnectorConfig,
} from '@shipit-ai/shared';
import { loadConfig } from './config.js';
import { createServer } from './server.js';
import { Neo4jService } from './services/neo4j-service.js';
import { SchemaService } from './services/schema-service.js';
import { ConnectorRegistry } from './services/connector-registry.js';
import { ConnectorAppStore } from './services/connector-app-store.js';
import {
  InMemoryConnectorRunStore,
  RedisConnectorRunStore,
  type ConnectorRunStore,
} from './services/connector-run-store.js';
import { wireSyncRuntime } from './services/sync-runtime.js';
import { AuditRetentionService } from './services/audit-retention-service.js';
import { resolveWebhookSecret } from './services/webhook-resolution.js';
import { GitHubAppService } from './services/github-app-service.js';
import {
  GitHubAppManifestService,
  resolveManifestTemplatePath,
} from './services/github-app-manifest-service.js';
import { OidcSettingsService } from './services/auth/oidc-settings-service.js';
import { SetupService } from './services/setup-service.js';
import { SettingsService } from './services/settings-service.js';
import { FeedbackService } from './services/feedback-service.js';
import {
  AgentStore,
  ApprovalStore,
  RUN_EVENTS_CHANNEL,
  RunQueue,
  RunStore,
  RunTokens,
  SecretBox,
  PLATFORM_KEY_ENV,
  TRIGGERS_CHANGED_CHANNEL,
  TriggerFirer,
  TriggerStore,
  createDb,
  createPool,
  type Db,
} from '@shipit-ai/agents';
import { KNOWLEDGE_WAKE_CHANNEL, KnowledgeStore } from '@shipit-ai/knowledge';
import { AiStatusService } from './services/ai/ai-status-service.js';
import { RunEventHub } from './services/ai/run-event-hub.js';
import { ensureBuiltinAgents } from './services/ai/builtin-agents.js';
import { KnowledgeStatusService } from './services/knowledge/knowledge-status-service.js';
import { KnowledgeSyncScheduler } from './services/knowledge-sync-scheduler.js';
import { CompositeConnectorRunner } from './services/composite-connector-runner.js';
import { getConnectorType } from './services/connector-types/index.js';
import {
  applyDerivedAuthConfig,
  evaluateAuthBootability,
  shouldEnterSetupMode,
} from './auth-bootability.js';
import { hydrateSecrets, makeSecretStore } from './secrets/index.js';

export { createServer } from './server.js';
export type { CreateServerOptions } from './server.js';
export { ConnectorRegistry, ConnectorVersionConflictError } from './services/connector-registry.js';
export type {
  ConnectorRunner,
  SyncRuntimeStatus,
  SyncRuntimeState,
} from './services/connector-registry.js';
export {
  InMemoryConnectorRunStore,
  RedisConnectorRunStore,
} from './services/connector-run-store.js';
export type { ConnectorRunStore } from './services/connector-run-store.js';
export { SyncScheduler } from './services/sync-scheduler.js';
export { WebhookRefetchQueue } from './services/webhook-refetch-queue.js';
export type {
  WebhookRefetchJob,
  WebhookRefetchQueueOptions,
} from './services/webhook-refetch-queue.js';
export { GitHubAppService, GitHubAppVersionConflictError } from './services/github-app-service.js';
export type { GitHubAppStatus } from './services/github-app-service.js';
export { GitHubAppManifestService } from './services/github-app-manifest-service.js';
export type {
  ManifestServiceOptions,
  ConversionResult,
} from './services/github-app-manifest-service.js';
export { OidcSettingsService } from './services/auth/oidc-settings-service.js';
export type {
  OidcSettingsInput,
  OidcSettingsServiceOptions,
} from './services/auth/oidc-settings-service.js';
export { SchemaService } from './services/schema-service.js';
export { Neo4jService } from './services/neo4j-service.js';
export type { GraphStats, NeighborhoodResult } from './services/neo4j-service.js';
export {
  makeSecretStore,
  hydrateSecrets,
  FileSecretStore,
  GsmSecretStore,
  SecretWriteForbiddenError,
} from './secrets/index.js';
export type { SecretStore, LogicalSecret } from './secrets/index.js';

async function main() {
  // Secret store + hydration MUST run before loadConfig(): in gsm mode
  // hydration populates the env vars (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_PATH,
  // OAuth/OIDC secrets) that the chart-seeded config's ${ENV} placeholders
  // reference. In file mode (default) this is a no-op.
  const registry = loadSecretsRegistry();
  const secretStore = makeSecretStore(registry);
  const hydration = await hydrateSecrets(secretStore, registry);
  const resolved = hydration.resolved;
  // gsm-gated: file mode also snapshots env-carried values into `hydrated`,
  // but nothing was pulled from GSM — logging would mislead (review IN7).
  if (secretStore.kind === 'gsm' && hydration.hydrated.length > 0) {
    console.log(
      `Hydrated ${hydration.hydrated.length} secret(s) from GSM: ${hydration.hydrated.join(', ')}` +
        (hydration.pemPath ? ` (PEM at ${hydration.pemPath})` : ''),
    );
  } else if (secretStore.kind === 'gsm') {
    console.log(
      'GSM secret store active; no secrets present yet (first run — use the onboarding wizard).',
    );
  }

  const config = loadConfig();

  // Derive runtime auth state from what hydration put in the env (OAuth
  // client present → providers.github.enabled, SHIPIT_AUTH_ADMINS →
  // admins[]). This is what lets a deployment leave setup mode without a
  // manual config edit — the committed yaml stays safe-by-default.
  applyDerivedAuthConfig(config, resolved, secretStore.kind);
  const boot = evaluateAuthBootability(config, resolved);

  // SETUP MODE decision — full predicate (and its security rationale)
  // lives in shouldEnterSetupMode(); see auth-bootability.ts. The
  // setup-completed latch is read straight from the store, not hydration:
  // once a deployment has EVER completed setup, a later secret loss must
  // fail loud instead of reopening the unauthenticated wizard.
  const setupCompleted =
    secretStore.kind === 'gsm' && (await secretStore.read('setup-completed')) !== null;
  const setupMode = shouldEnterSetupMode({
    bootable: boot.bootable,
    missing: boot.missing,
    storeKind: secretStore.kind,
    hydratedCount: hydration.hydrated.length,
    setupCompleted,
    // Dev-only escape hatch so the setup flow can be exercised without GSM.
    forced: process.env.SHIPIT_FORCE_SETUP_MODE === '1',
  });

  // Relative paths inside `shipit.config.yaml` should be relative to the
  // config file's directory, not the process cwd. Turbo runs the api-server
  // with cwd = `packages/api-server/`, so `./config/shipit-schema.yaml`
  // would otherwise miss the file that lives at the repo root.
  const configPaths = findConfigPaths();
  const configDir = dirname(configPaths.basePath);

  if (setupMode) {
    console.log(
      'Booting in SETUP MODE — auth is not configured yet:\n' +
        boot.messages.map((m) => `  - ${m}`).join('\n') +
        '\nOnly /api/health and the setup wizard endpoints are served. ' +
        'Open the web UI at /setup to complete first-run setup.',
    );

    // Minimal service set: just what the wizard needs. The manifest flow
    // mints the GitHub App (incl. the OAuth client) and persists it via
    // the secret store; everything else — Neo4j, Redis, scheduler,
    // schema — waits for the post-setup restart.
    const githubAppService = new GitHubAppService({
      localConfigPath: configPaths.localPath,
      appConfig: config.connectors.github.app,
    });
    const githubAppManifestService = new GitHubAppManifestService({
      templatePath: resolveManifestTemplatePath(),
      appService: githubAppService,
      keyDir: process.env.SHIPIT_GITHUB_APP_KEY_DIR,
      secretStore,
    });
    const setupService = new SetupService({ secretStore, resolved });

    const server = await createServer({
      logger: true,
      setupMode: true,
      config,
      setupService,
      githubAppService,
      githubAppManifestService,
      localConfigPath: configPaths.localPath,
      configPaths: { basePath: configPaths.basePath, localPath: configPaths.localPath },
    });

    await server.listen({ port: config.backend.api.port, host: '0.0.0.0' });
    console.log(`ShipIt-AI API server listening on port ${config.backend.api.port} (setup mode)`);

    const shutdownSetup = async () => {
      await server.close();
      process.exit(0);
    };
    process.on('SIGTERM', shutdownSetup);
    process.on('SIGINT', shutdownSetup);
    return;
  }

  const { neo4j, schema, api } = config.backend;
  const schemaPath = isAbsolute(schema.path) ? schema.path : resolve(configDir, schema.path);

  // Password provenance: the accessor (GSM hydration / NEO4J_PASSWORD env)
  // is the source of truth; the config value remains as the carrier for
  // local-dev shipit.config.local.yaml literals (an explicit non-goal to
  // change) and for the core-writer process, which consumes the ${ENV}
  // substitution without running secret hydration.
  const neo4jService = new Neo4jService(
    neo4j.uri,
    neo4j.user,
    resolved.get(neo4j.passwordSecret) ?? neo4j.password,
  );
  const schemaService = new SchemaService(schemaPath);

  // GraphEditEvent audit-retention cleanup. Bounds the otherwise-unbounded
  // growth of manual-edit audit nodes (deferred S6 follow-up from
  // docs/agent/plans/manual-edit-write-path.md). Default ON at 90 days; set
  // accessControl.manualWrite.auditRetentionDays = 0 to disable. The scheduler
  // (daily repeatable BullMQ job) is wired below in wireSyncRuntime, gated on
  // both Redis presence and this service being enabled.
  const auditRetentionService = new AuditRetentionService(neo4jService, {
    retentionDays: config.accessControl.manualWrite.auditRetentionDays,
  });

  // Locate the local config file so the registry can write connector edits
  // back. Falls back to the sibling shipit.config.local.yaml of whatever
  // base config we loaded.
  const { localPath } = configPaths;

  // Run history is operational state, not configuration — it lives in
  // Redis (capped LIST per connector) instead of being re-serialized into
  // shipit.config.local.yaml on every poll. The registry accepts an
  // in-memory fallback so the api-server still boots cleanly when Redis
  // is unreachable; in that mode the /runs endpoint just shows whatever
  // accumulated since process start, and operators see the same Redis
  // warning the scheduler logs.
  let runStoreRedis: Redis | null = null;
  let runStore: ConnectorRunStore;
  if (config.backend.redis.url) {
    runStoreRedis = new Redis(config.backend.redis.url, { maxRetriesPerRequest: null });
    // ioredis is an EventEmitter; an emitted 'error' with no listener rethrows
    // as an uncaughtException and crashes the process. Attach a logging handler
    // so a Redis blip (or a full Redis) degrades run-history persistence instead
    // of taking the API down. Run-history writes themselves reject as promises
    // handled by their callers; this guards the connection-level 'error'.
    runStoreRedis.on('error', (err: Error) => {
      console.warn(
        `ConnectorRunStore Redis error (run history degraded, API stays up): ${err.message}`,
      );
    });
    runStore = new RedisConnectorRunStore(runStoreRedis);
    console.log('ConnectorRunStore using Redis at', config.backend.redis.url);
  } else {
    runStore = new InMemoryConnectorRunStore();
    console.warn(
      'No Redis URL configured — connector run history will not persist across restarts.',
    );
  }

  // Durable connector store (GSM blob). On gsm deployments this is the
  // authoritative home for runtime-created connectors + their per-org PEMs;
  // committed config.connectors.instances is only a first-run seed. No-op in
  // file/local mode, where the local filesystem already persists everything.
  const connectorAppStore = new ConnectorAppStore({
    store: secretStore,
    keyDir: process.env.SHIPIT_GITHUB_APP_KEY_DIR,
  });
  // loadAndMaterialize writes any per-org PEMs back to disk and returns the
  // instances. `null` = no blob yet (first run / file mode) → seed from the
  // committed config; a (possibly empty) array = blob is authoritative.
  const rehydratedConnectors = await connectorAppStore.loadAndMaterialize();
  let initialConnectors = config.connectors.instances;
  if (rehydratedConnectors !== null) {
    initialConnectors = rehydratedConnectors;
    console.log(`Rehydrated ${rehydratedConnectors.length} connector(s) from GSM connector-apps`);
  } else if (secretStore.kind === 'gsm' && config.connectors.instances.length > 0) {
    // First boot on gsm with committed connectors: seed the blob so future
    // boots are blob-authoritative (and a runtime delete can't resurrect them).
    await connectorAppStore.sync(config.connectors.instances);
  }

  const connectorRegistry = new ConnectorRegistry({
    localConfigPath: localPath,
    initial: initialConnectors,
    runStore,
    durableStore: connectorAppStore,
  });

  // Boot readiness assertion (spec 4): warn LOUDLY for any connector that
  // resolves a GitHub App id but has neither a materialized per-App webhook
  // secret nor an applicable global secret. Such a connector's deliveries will
  // 202-without-action (no resolvable secret) instead of being verified —
  // "should-exist-but-missing". Non-fatal; the receiver still boots.
  for (const connector of connectorRegistry.list()) {
    if (connector.type !== 'github') continue;
    const wh = resolveWebhookSecret(
      connector as GitHubConnectorConfig,
      config.connectors.github.app,
      resolved,
      process.env,
    );
    if (wh.appId && wh.source === 'none') {
      console.warn(
        `WEBHOOK SECRET MISSING: connector "${connector.id}" resolves App id ${wh.appId} ` +
          `but has no materialized per-App webhook secret and no usable global secret ` +
          `(reason=${wh.reason}). Its webhook deliveries will be acknowledged without ` +
          `verification/refetch until the secret is materialized.`,
      );
    }
  }

  // GitHubAppService holds a live reference to the same object the
  // scheduler will receive as `globalApp`, so a PUT to /github/app
  // propagates without a server restart.
  const githubAppService = new GitHubAppService({
    localConfigPath: localPath,
    appConfig: config.connectors.github.app,
  });

  // Manifest service handles the "Create App from template" flow.
  // Template ships inside the api-server package (resolved relative to
  // the module, env-overridable); the manifest endpoint substitutes
  // hook/redirect URLs at request time so each instance points at its
  // own ingress.
  const githubAppManifestService = new GitHubAppManifestService({
    templatePath: resolveManifestTemplatePath(),
    appService: githubAppService,
    // Local-dev default; container deploys override.
    keyDir: process.env.SHIPIT_GITHUB_APP_KEY_DIR,
    secretStore,
  });

  // OIDC settings service: persists client secret via SecretStore (GSM in
  // prod) and public identifiers (issuerUrl, clientId) to
  // shipit.config.local.yaml. Lives alongside the manifest service since
  // both write to the same local config file.
  const oidcSettingsService = new OidcSettingsService({
    localConfigPath: localPath,
    authConfig: config.accessControl.auth,
    secretStore,
  });

  // Wire the BullMQ-backed scheduler whenever Redis is reachable.
  //
  // Earlier versions of this block gated scheduler attachment on having
  // an App configured at boot (`GITHUB_APP_ID` + key path). That created
  // a silent footgun: users who configured the App at runtime via the
  // manifest flow would end up with the registry's default NoopRunner
  // still attached. Their `triggerSync` calls returned an idle status
  // without running anything; the card showed "disconnected" forever.
  //
  // The scheduler's constructor doesn't read keys upfront — it resolves
  // App credentials per job via `resolveAppCredentials(connector, this.globalApp)`,
  // and `globalApp` is a live reference so a later `PUT /github/app`
  // updates the value the scheduler sees on the next job. Safe to attach
  // eagerly: jobs that fire before any App is configured record a
  // friendly APP_NOT_CONFIGURED error and the user sees the actual
  // diagnostic rather than a phantom "disconnected" state.
  // LIVE REFERENCE — must stay aliased to the same object the
  // GitHubAppService mutates on PUT /github/app. The scheduler reads
  // `globalApp.id` / `globalApp.privateKeyPath` on every job, so a write
  // from the wizard or manifest flow propagates without restart. Two
  // footguns that silently break this:
  //   - Spreading `{...config.connectors.github.app}` here would copy the
  //     object and freeze the scheduler at boot-time values.
  //   - `Object.freeze(config.connectors.github.app)` anywhere in the
  //     pipeline would make GitHubAppService.update()'s in-place mutation
  //     throw silently (strict mode) or no-op (sloppy).
  // See docs/agent/patterns/live-reference-for-hot-reload.md and ADR
  // `per-org-github-app-override` for the broader pattern.
  const gh = config.connectors.github.app;
  // Wiring extracted to wireSyncRuntime so its silent-degradation arm is
  // testable (see services/sync-runtime.ts + its tests). It constructs the
  // event bus, scheduler and webhook-refetch queue, swaps the registry's
  // NoopRunner for the live scheduler on success, and keeps the API up (on the
  // NoopRunner) if any of that throws. `eventBus` is shared with createServer
  // so the login callback upserts the authenticated user as a Person.
  const { eventBus, scheduler, webhookRefetch, auditRetention } = wireSyncRuntime({
    redisUrl: config.backend.redis.url,
    registry: connectorRegistry,
    // Live reference, not a snapshot — see live-reference-for-hot-reload
    // in docs/agent/patterns/.
    globalApp: gh,
    concurrency: config.connectors.github.rateLimits.maxConcurrentSyncs,
    // null inside wireSyncRuntime when disabled or no Redis; daily cleanup
    // started after the server listens.
    auditRetention: auditRetentionService,
    keyDir: process.env.SHIPIT_GITHUB_APP_KEY_DIR,
    // Kubernetes linking tiers compare against what GitHub already wrote, with
    // the source's casing. `_source_org` is `github/<org>` on every GitHub node.
    lookupRepositoryNames: async (org) =>
      (
        await neo4jService.runQuery(
          'MATCH (r:Repository) WHERE r._source_org = $org RETURN r.name AS name',
          { org: `github/${org}` },
        )
      ).map((r) => String(r.get('name'))),
    lookupTeamSlugs: async (org) =>
      (
        await neo4jService.runQuery(
          'MATCH (t:Team) WHERE t._source_org = $org RETURN t.slug AS slug',
          {
            org: `github/${org}`,
          },
        )
      ).map((r) => String(r.get('slug'))),
  });

  try {
    await schemaService.loadSchema();
  } catch (err) {
    // The previous swallow-and-warn was silent enough that an ENOENT (the
    // common cause in dev) presented as "schema editor is broken" with no
    // log signal beyond a single line at boot. Include the resolved path
    // and the underlying error so the next person debugging this can act.
    console.warn(
      `Could not load schema from ${schemaPath} (cwd=${process.cwd()}, configDir=${configDir}): ${(err as Error).message}. Starting with no schema.`,
    );
  }

  // Backs the admin /api/settings hub. Holds the same live globalApp reference
  // (gh) + stores + registry + refetch port the rest of the server uses, so a
  // webhook-secret/allow-list write is visible to the receiver without a
  // restart.
  const settingsService = new SettingsService({
    secretStore,
    globalApp: gh,
    registry: connectorRegistry,
    connectorAppStore,
    webhookRefetch: webhookRefetch ?? undefined,
    resolved,
  });

  // Backs the in-app "Report a problem" widget. Live reference to
  // config.feedback; reads the issue-filing PAT from the resolved secrets
  // accessor via config.feedback.tokenSecret. Reuses the run-store Redis
  // client for per-user rate limiting.
  const feedbackService = new FeedbackService({
    feedback: config.feedback,
    tokenSecret: config.feedback.tokenSecret,
    resolved,
    redis: runStoreRedis,
  });

  // User-defined AI agents and the knowledge layer share one Postgres pool.
  // Postgres is optional: with both features off or no database URL, no pool
  // is opened, the stores stay unwired and their routes answer 503 while the
  // rest of the API runs as before. The pool connects lazily, so an
  // unreachable database does not fail boot either; the status services
  // report it per request.
  const agentPool =
    (config.ai.enabled || config.knowledge.enabled) && config.ai.database.url
      ? createPool({ connectionString: config.ai.database.url })
      : null;
  const agentDb: Db | null = agentPool ? createDb(agentPool) : null;
  const agentStore = agentDb ? new AgentStore(agentDb) : undefined;
  // Runs are queued for the agent runner on Redis; with no Redis there is no
  // queue, and the run routes answer 503 instead of creating runs nobody works.
  // The pool may be open for the knowledge layer alone, so check ai.enabled too.
  const runQueue =
    config.ai.enabled && agentDb && config.backend.redis.url
      ? new RunQueue({ redisUrl: config.backend.redis.url })
      : undefined;
  // Trigger definitions need only the database. Firing one starts a run, so the
  // firer needs the queue too.
  const triggerStore = agentDb ? new TriggerStore(agentDb) : undefined;
  const triggerFirer =
    agentDb && runQueue
      ? new TriggerFirer({
          db: agentDb,
          queue: runQueue,
          models: config.ai.models,
          maxRunsPerHour: config.ai.triggers.maxRunsPerHour,
          maxChainDepth: config.ai.triggers.maxChainDepth,
          log: (message) => console.warn(message),
        })
      : undefined;
  // The runner also reconciles schedules on a timer, so a lost message only delays it.
  const triggerRedis = runStoreRedis;
  const notifyTriggersChanged = triggerRedis
    ? () => {
        triggerRedis.publish(TRIGGERS_CHANGED_CHANNEL, '1').catch((err: Error) => {
          console.warn(`Could not tell the runner that triggers changed: ${err.message}`);
        });
      }
    : undefined;
  // Live run updates: one subscriber connection (a subscribed ioredis client
  // can do nothing else) fanned out to every open /api/runs/:id/stream.
  let runEventsSubscriber: Redis | null = null;
  let runEvents: RunEventHub | undefined;
  if (config.ai.enabled && agentDb && config.backend.redis.url) {
    runEventsSubscriber = new Redis(config.backend.redis.url, { maxRetriesPerRequest: null });
    runEventsSubscriber.on('error', (err: Error) => {
      console.warn(`Run events subscriber error (live run updates degraded): ${err.message}`);
    });
    runEventsSubscriber.subscribe(RUN_EVENTS_CHANNEL).catch((err: Error) => {
      console.warn(`Run events subscribe failed (live run updates off): ${err.message}`);
    });
    runEvents = new RunEventHub(runEventsSubscriber);
  }
  // null when the key is missing or malformed: only what needs it is off
  // (webhook triggers, and agents calling the API with run tokens).
  const platformKey = process.env[PLATFORM_KEY_ENV];
  const secretBox = SecretBox.fromBase64Key(platformKey);
  const runTokens = RunTokens.fromBase64Key(platformKey);
  const aiStatus = new AiStatusService({
    config: config.ai,
    db: agentDb,
    redis: runStoreRedis,
    platformKey: secretBox !== null,
    log: (message) => console.warn(message),
  });
  console.log(
    agentPool
      ? 'Agent features: database configured.'
      : 'Agent features: off (ai.enabled is false or ai.database.url is empty).',
  );

  // Knowledge layer. Same optionality as agents: without a database the status
  // route explains what is missing and nothing is scheduled.
  const knowledgeStore = agentDb && config.knowledge.enabled ? new KnowledgeStore(agentDb) : null;
  const knowledgeStatus = new KnowledgeStatusService({
    knowledge: config.knowledge,
    ai: config.ai,
    db: agentDb,
    store: knowledgeStore,
    redis: runStoreRedis,
    log: (message) => console.warn(message),
  });
  console.log(
    knowledgeStore
      ? 'Knowledge layer: database configured.'
      : 'Knowledge layer: off (knowledge.enabled is false or ai.database.url is empty).',
  );

  // Knowledge connectors are scheduled on their own queue; the registry sees
  // one runner that fans out to both. Needs Redis (the queue) and the store.
  let knowledgeScheduler: KnowledgeSyncScheduler | null = null;
  if (knowledgeStore && scheduler && config.backend.redis.url) {
    try {
      const wakeRedis = runStoreRedis;
      knowledgeScheduler = new KnowledgeSyncScheduler({
        redisUrl: config.backend.redis.url,
        registry: connectorRegistry,
        store: knowledgeStore,
        // Spread keeps the SAME globalApp object (the live reference the App
        // service mutates); only the knowledge limit is added.
        buildContext: {
          ...scheduler.context,
          maxDocumentChars: config.knowledge.index.maxDocumentChars,
        },
        budgetMs: config.knowledge.sync.maxRunMinutes * 60_000,
        reconcileCron: config.knowledge.sync.reconcileCron,
        isAvailable: () => knowledgeStatus.ingestionAvailable(),
        wake: wakeRedis
          ? async () => {
              await wakeRedis.publish(KNOWLEDGE_WAKE_CHANNEL, '');
            }
          : undefined,
      });
      connectorRegistry.setRunner(
        new CompositeConnectorRunner({
          graph: scheduler,
          knowledge: knowledgeScheduler,
          hasGraphFacet: (cfg) => Boolean(getConnectorType(cfg.type)?.build),
        }),
      );
    } catch (err) {
      console.warn(
        `Knowledge scheduling failed to start (knowledge syncs off, API stays up): ${(err as Error).message}`,
      );
    }
  }

  const server = await createServer({
    logger: true,
    neo4jService,
    schemaService,
    connectorRegistry,
    githubAppService,
    githubAppManifestService,
    oidcSettingsService,
    settingsService,
    feedbackService,
    // Active-mode /api/setup/status (behind auth) — used by the wizard's
    // post-restart poll and for ops debugging. The mutating setup routes
    // 409 outside setup mode.
    setupService: new SetupService({ secretStore, resolved }),
    configPaths: { basePath: configPaths.basePath, localPath },
    config,
    // Same client the scheduler publishes through; lets the login callback
    // upsert the signed-in user as a Person. undefined when Redis is absent.
    eventBus: eventBus ?? undefined,
    // Coalesced webhook refetch port. undefined when Redis is absent — the
    // receiver still verifies HMAC and 202s without enqueueing.
    webhookRefetch: webhookRefetch ?? undefined,
    // The Redis client used by the session store reuses the run-store
    // connection when present so a single deployment doesn't open two
    // ioredis instances for sibling concerns. When auth is disabled
    // (the default), the session store is never registered so the absence
    // of a Redis URL stays a soft warning rather than a hard boot failure.
    redis: runStoreRedis ?? undefined,
    resolved,
    agentStore,
    runStore: agentDb ? new RunStore(agentDb) : undefined,
    approvalStore: agentDb ? new ApprovalStore(agentDb) : undefined,
    runQueue,
    runEvents,
    triggerStore,
    triggerFirer,
    secretBox,
    runTokens,
    notifyTriggersChanged,
    aiStatus,
    knowledgeStatus,
    knowledgeStore: knowledgeStore ?? undefined,
    knowledgeScheduler: knowledgeScheduler ?? undefined,
  });

  // The built-in Graph assistant backs Ask. Seeded once the database answers
  // and a model is configured; until then it retries every minute, quietly.
  if (agentStore && config.ai.enabled) {
    const seed = async (): Promise<boolean> => {
      try {
        return await ensureBuiltinAgents(agentStore, config.ai, (m) => console.log(m));
      } catch (err) {
        console.warn(`Built-in agents not seeded yet: ${(err as Error).message}`);
        return false;
      }
    };
    if (!(await seed())) {
      const retry = setInterval(() => {
        void seed().then((done) => done && clearInterval(retry));
      }, 60_000);
      retry.unref();
    }
  }

  // Start any pre-configured connectors after the server is constructed so
  // the runner attaches once the rest of the wiring (event bus, etc.) is in
  // place. Tests typically skip this entirely.
  //
  // `startRunner` is internally resilient (it degrades per-connector on a Redis
  // OOM rather than throwing); this try/catch is belt-and-suspenders so NO
  // unexpected boot-enqueue rejection can bubble out of the un-`.catch()`ed
  // main() as a process-killing unhandledRejection. The API must come up and
  // serve /api/health even when Redis is at maxmemory — syncs just stay
  // degraded until Redis drains. See scar redis-memory-limit-below-dataset-oomkills.
  try {
    await connectorRegistry.startRunner();
  } catch (err) {
    console.warn(
      `Connector scheduling failed at boot (syncs degraded, API stays up): ${(err as Error).message}`,
    );
  }

  // Register the daily audit-retention cleanup job. null when retention is
  // disabled or no Redis is configured. Belt-and-suspenders try/catch (same
  // rationale as startRunner above): a boot-time enqueue rejection must never
  // bubble out of main() as a process-killing unhandledRejection.
  try {
    await auditRetention?.start();
  } catch (err) {
    console.warn(
      `Audit-retention scheduling failed at boot (cleanup degraded, API stays up): ${(err as Error).message}`,
    );
  }

  try {
    await server.listen({ port: api.port, host: '0.0.0.0' });
    console.log(`ShipIt-AI API server listening on port ${api.port}`);
  } catch (err) {
    server.log.error(err);
    await neo4jService.close();
    process.exit(1);
  }

  // Runs once: a second signal (Kubernetes, or an impatient Ctrl-C) must not
  // close everything twice; pg's pool, for one, throws on a second end().
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await server.close();
    if (scheduler) await scheduler.close();
    if (knowledgeScheduler) await knowledgeScheduler.close();
    if (webhookRefetch) await webhookRefetch.close();
    if (auditRetention) await auditRetention.close();
    // The event bus owns its own Queue + stream connections (the scheduler's
    // close() only tears down the worker/queue it created), so close it here.
    if (eventBus) await eventBus.close();
    if (runStoreRedis) runStoreRedis.disconnect();
    if (runQueue) await runQueue.close();
    if (runEventsSubscriber) runEventsSubscriber.disconnect();
    if (agentPool) await agentPool.end();
    await neo4jService.close();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main();
