// Fixtures for the schedule suites: an enabled schedule trigger as the store
// returns it.
import { randomUUID } from 'node:crypto';
import type { TriggerRecord } from '@shipit-ai/agents';

export const scheduleTrigger = (cron = '0 9 * * 1', timezone = 'Europe/Berlin'): TriggerRecord => ({
  id: randomUUID(),
  targetKind: 'agent',
  targetId: randomUUID(),
  kind: 'schedule',
  config: { cron, timezone },
  inputTemplate: null,
  writePolicy: 'as_granted',
  enabled: true,
  hasSecret: false,
  revision: 1,
  createdBy: 'admin@example.com',
  updatedBy: 'admin@example.com',
  createdAt: '2026-12-18T09:00:00.000Z',
  updatedAt: '2026-12-18T09:00:00.000Z',
});
