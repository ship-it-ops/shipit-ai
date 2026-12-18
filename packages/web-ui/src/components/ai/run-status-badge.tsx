'use client';

import { Badge } from '@ship-it-ui/ui';
import type { RunStatus } from '@/lib/agents-api';

const STATUS: Record<
  RunStatus,
  { label: string; variant: 'ok' | 'err' | 'warn' | 'accent' | 'neutral' }
> = {
  queued: { label: 'Queued', variant: 'neutral' },
  running: { label: 'Running', variant: 'accent' },
  waiting_input: { label: 'Waiting for a reply', variant: 'neutral' },
  waiting_approval: { label: 'Waiting for approval', variant: 'warn' },
  succeeded: { label: 'Succeeded', variant: 'ok' },
  failed: { label: 'Failed', variant: 'err' },
  cancelled: { label: 'Cancelled', variant: 'neutral' },
};

/** Every status with its label, for a filter. */
export const RUN_STATUS_OPTIONS = Object.entries(STATUS).map(([value, { label }]) => ({
  value,
  label,
}));

export function RunStatusBadge({ status }: { status: RunStatus }) {
  const s = STATUS[status] ?? { label: status, variant: 'neutral' as const };
  return (
    <Badge variant={s.variant} size="sm">
      {s.label}
    </Badge>
  );
}
