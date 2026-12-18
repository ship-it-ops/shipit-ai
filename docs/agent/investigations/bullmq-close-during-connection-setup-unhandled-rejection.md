---
type: investigation
status: active
created: 2026-12-14
updated: 2026-12-14
summary: A red Integration job with all agent-runner tests passing and one unhandled "Connection is closed." is BullMQ 5.79.1 closed while a connection was still being set up. RunQueue and RunWorker now wait for set-up first (se…
paths:
  [
    packages/agents/src/run-queue.ts,
    packages/agent-runner/src/process/run-worker.ts,
    packages/agents/src/slow-setup-redis.ts,
    packages/agent-runner/src/__tests__/runner-process.integration.test.ts,
  ]
---

# Integration goes red with every agent-runner test passing: BullMQ closed during connection set-up leaves an unhandled `Connection is closed.`

## Symptoms

- The `Integration (Neo4j, Redis, Postgres)` job fails in the step
  `agent-runner integration (Postgres, Redis)` although every test passes
  (`Tests 42 passed (42)`, `Errors 1 error`).
- Vitest reports one unhandled rejection, `Error: Connection is closed.`, thrown from
  `ioredis/built/redis/event_handler.js:214` (the `close` handler that fails every command
  still waiting), "originated in `src/__tests__/runner-process.integration.test.ts`", latest
  test `re-queues a run whose worker died, and the run is finished by another`.
- Intermittent, and unrelated to the commit it lands on. Seen on `main` at `da862c9`
  (2026-10-06, run 37474629260), on a Dependabot branch (2026-10-21, run 39527714274) and on
  `main` at `6fe5cd7` (2026-12-14, run 49213463824, a notes-only merge). Re-running the job
  passed each time it was tried.

## Root cause

A race inside BullMQ 5.79.1 (`dist/cjs/classes/redis-connection.js`), confirmed by
reproduction on 2026-12-14.

1. A `Queue` or `Worker` starts setting its connection up in its constructor:
   `this.initializing = this.init()` and, on the next line (87),
   `this.initializing.catch(err => this.emit('error', err))`.
2. Once ioredis is connected, `init()` asks Redis for its version (line 198, an `INFO` sent
   from `getRedisVersionAndType`, line 448) and only then marks the connection `ready`.
3. `close()` on a connection that is still `initializing` disconnects the socket at once and,
   in its `finally`, calls `removeAllListeners()` (line 436).
4. If that `INFO` was waiting for its answer, ioredis fails it with `Connection is closed.`,
   `init()` rejects, and the handler from step 1 emits `'error'` on an emitter that now has no
   listeners. Node throws for that, inside the handler, so the promise the handler returned
   rejects with nobody holding it.

Closing earlier (not connected yet) or later (ready) is clean; only the gap between
connecting and the `INFO` answer leaks. The runner-process suite hits it because a test such
as `writes the runner heartbeat with a 60-second expiry` builds a queue and a worker (three
connections) and closes them a few milliseconds later. The rejection surfaces a moment after,
during the next test, which is why Vitest names `re-queues a run whose worker died…`.

How it was confirmed:

- **Reproduced.** The test file run 8 at a time against local Redis and Postgres: 25 of 40
  runs failed with this exact error. One at a time: 40 of 40 passed.
- **Traced.** In failing runs the commands still waiting when a connection closed included
  BullMQ's set-up `INFO`; in passing runs they never did. A scratch check showed
  `emit('error', "Connection is closed.")` on a connection with 0 listeners and status
  `closed`, followed by the stray rejection.
- **Condition removed.** A scratch patch that made every close wait for `initializing` first:
  0 of 16 runs failed, against 4 of 8 without it under the same load.
- **On demand.** A stand-in Redis that answers the set-up `INFO` 100 ms late
  (`startRedisWithSlowSetup`) makes the leak happen every time: once for a queue, twice for a
  worker (it has two connections).

## Ruled out

- **The commit it failed on.** `6fe5cd7` changes notes only, and the commit before it passed.
- **The sync-runtime teardown race**
  ([sync-runtime-itest-connection-closed-teardown-race](sync-runtime-itest-connection-closed-teardown-race.md)).
  Same error text and the same ioredis line, but another suite (api-server) and another
  explanation (a worker closed while it works a job). Here the tests wait for their job to
  finish before closing, and the leak comes from a test that enqueues nothing. The 2026-10-06
  and 2026-10-21 failures above were put down to that race at the time
  (`decisions/dependabot-resolution-strategy.md`, round 9); they were this one.
- **A missing `'error'` listener of ours.** `RunQueue` and `RunWorker` both attach one. The
  rejection belongs to a promise inside BullMQ that our code cannot reach.
- **The worker's blocking wait for a job.** A `BZPOPMIN` was waiting at close in passing runs
  too.

## Fix

`setUpBeforeClose` in `packages/agents/src/run-queue.ts`: wait for `waitUntilReady()`, for
at most 1 second, before closing. `RunQueue.close()` and `RunWorker.close()` call it. The
wait is bounded because with Redis down set-up never finishes, and shutdown must not wait for
Redis; the cost is that closing with Redis down now takes 1 second longer per queue or worker.

Regression tests that fail on demand without the fix: `run-queue.test.ts` and
`run-worker.test.ts`, both `leaves no stray rejection when closed while … still being set
up`. Checked against the original reproduction as well: 0 of 40 runs failed under the same
load.

Not checked: whether a newer BullMQ fixes the race (5.81.6 was the newest 5.x on 2026-12-14).
If one does, the wait becomes unnecessary but stays harmless.

## The same pattern elsewhere (not changed)

These close a BullMQ queue or worker directly, so a close within milliseconds of creation
could leak the same rejection in their suites: `sync-scheduler.ts`,
`knowledge-sync-scheduler.ts`, `webhook-refetch-queue.ts` and `audit-retention-scheduler.ts`
in `packages/api-server/src/services/`, and `consumer.ts`, `producer.ts` and `replay.ts` in
`packages/event-bus/src/bullmq/`. The first symptom in the sync-runtime investigation (before
its 2026-09-15 fix) has this signature and may have been this cause; that was not checked.
If one of those suites goes red this way, call `setUpBeforeClose` before its `close()`.
