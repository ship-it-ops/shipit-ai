// Entry point for the agent-runner process (design §Packages and processes).
// It works the runs the api-server queues: calls models on Vertex AI, runs the
// tools each agent is granted, and records everything in Postgres.
//
// Like core-writer/src/main.ts, this file only wires production adapters into
// the parts the suites test with fakes. A missing agent prerequisite never
// stops the process (design §Feature gating): it logs why and waits, and GET
// /ai/status shows the runner as down until it is working.
import { hostname } from 'node:os';
import { Redis } from 'ioredis';
import {
  ApprovalStore,
  createDb,
  createPool,
  EXPECTED_SCHEMA_VERSION,
  RunTokens,
  RunQueue,
  RunStore,
  TriggerFirer,
  TriggerStore,
} from '@shipit-ai/agents';
import { createNeo4jClient } from '@shipit-ai/mcp-server/tools';
import { loadConfig } from '@shipit-ai/shared';
import { AgentLoop } from './loop/agent-loop.js';
import { VertexModelClient } from './model/vertex-model-client.js';
import { Housekeeping } from './process/housekeeping.js';
import { waitForSchema } from './process/prerequisites.js';
import { RedisRunEvents } from './process/run-events.js';
import { RunWorker } from './process/run-worker.js';
import { graphTools } from './tools/graph-tools.js';
import { graphWriteTools } from './tools/graph-write-tools.js';
import { RunCompletedSweep } from './triggers/run-completed-sweep.js';
import { Schedules } from './triggers/schedules.js';

function idle(reason: string): void {
  console.warn(`Agent runner idle: ${reason}.`);
  // Stay up so the Deployment does not crash-loop; a config change restarts the pod.
  setInterval(() => {}, 1 << 30);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const { ai } = config;
  if (!ai.enabled) return idle('ai.enabled is false');
  if (!ai.database.url) return idle('ai.database.url is empty');
  if (!config.backend.redis.url) return idle('backend.redis.url is empty');
  if (!ai.vertex.project)
    console.warn('Agent runner: ai.vertex.project is empty; model calls will fail.');

  const pool = createPool({
    connectionString: ai.database.url,
    max: ai.runner.concurrency + 2,
    onError: (err) => console.error(`Agent runner Postgres pool error: ${err.message}`),
  });
  const db = createDb(pool);
  await waitForSchema(db, EXPECTED_SCHEMA_VERSION);

  const owner = `${hostname()}-${process.pid}`;
  const redis = new Redis(config.backend.redis.url, { maxRetriesPerRequest: null });
  redis.on('error', (err: Error) => console.warn(`Agent runner Redis error: ${err.message}`));
  const events = new RedisRunEvents(redis);
  const runs = new RunStore(db);
  const approvals = new ApprovalStore(db);
  const neo4j = createNeo4jClient(
    config.backend.neo4j.uri,
    config.backend.neo4j.user,
    config.backend.neo4j.password,
  );

  const queue = new RunQueue({ redisUrl: config.backend.redis.url });
  const triggers = new TriggerStore(db);
  const warn = (message: string) => console.warn(`Agent runner: ${message}`);
  const firer = new TriggerFirer({
    db,
    queue,
    models: ai.models,
    maxRunsPerHour: ai.triggers.maxRunsPerHour,
    maxChainDepth: ai.triggers.maxChainDepth,
    log: warn,
  });
  const sweep = new RunCompletedSweep({ triggers, runs, firer, log: warn });

  // The write tools call the API as the agent, so they need its address and
  // the platform key that signs run tokens. Without either, they are left out.
  const tokens = RunTokens.fromBase64Key(process.env.SHIPIT_AGENT_PLATFORM_KEY);
  const writeTools =
    ai.runner.apiUrl && tokens ? graphWriteTools({ apiUrl: ai.runner.apiUrl, tokens }) : [];
  if (writeTools.length === 0) {
    const missing = [
      ...(ai.runner.apiUrl ? [] : ['ai.runner.apiUrl']),
      ...(tokens ? [] : ['SHIPIT_AGENT_PLATFORM_KEY']),
    ];
    warn(`graph write tools are not offered: ${missing.join(' and ')} missing or invalid.`);
  }

  const loop = new AgentLoop({
    runs,
    model: new VertexModelClient({ project: ai.vertex.project, location: ai.vertex.location }),
    tools: [...graphTools(neo4j, { rateLimits: config.backend.mcp.rateLimits }), ...writeTools],
    models: ai.models,
    ceilings: ai.limits,
    toolResultChars: ai.limits.toolResultChars,
    approvals,
    approvalTtlHours: ai.approvals.ttlHours,
    owner,
    publish: (event) => events.publish(event),
    // A chain's next step starts at once, not at the sweep's next tick.
    onRunFinished: () => void sweep.sweep(),
  });
  const worker = new RunWorker({
    redisUrl: config.backend.redis.url,
    concurrency: ai.runner.concurrency,
    runtime: loop,
  });
  const housekeeping = new Housekeeping({
    runs,
    approvals,
    redis,
    queue,
    publish: (event) => events.publish(event),
    chatIdleMinutes: ai.limits.chatIdleMinutes,
  });
  housekeeping.start();
  const schedules = new Schedules({
    redisUrl: config.backend.redis.url,
    triggers,
    firer,
    log: warn,
  });
  const shutdown = async (signal: string): Promise<void> => {
    console.log(`Agent runner received ${signal}, shutting down...`);
    try {
      // First, so no new firing starts a run while the rest shuts down.
      sweep.stop();
      await schedules.close();
      housekeeping.stop();
      // Waits for runs in progress; a run cut off later resumes on another worker.
      await worker.close();
      // A sweep in flight still needs the queue and the database.
      await sweep.settled();
      await queue.close();
      await redis.quit();
      await neo4j.close();
      await pool.end();
    } catch (err) {
      console.error(`Agent runner shutdown error: ${(err as Error).message}`);
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  // The worker is already taking runs, so the handlers above come before any
  // wait: a signal during start-up must still shut down cleanly.
  sweep.start();
  // Never rejects; with Redis down it gives up waiting and keeps trying.
  await schedules.start();
  console.log(
    `Agent runner ${owner} working (concurrency ${ai.runner.concurrency}, ${ai.models.length} models).`,
  );
}

void main().catch((err) => {
  console.error('Agent runner crashed during startup:', err);
  process.exit(1);
});
