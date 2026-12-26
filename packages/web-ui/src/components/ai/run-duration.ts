import type { Run } from '@/lib/agents-api';

/**
 * How long a run took, the one way Activity and the run page show it:
 * '< 1 s', '42 s', '3 min 5 s', '2 h 10 min'. null until the run has started and finished.
 */
export function runDuration({
  startedAt,
  finishedAt,
}: Pick<Run, 'startedAt' | 'finishedAt'>): string | null {
  if (!startedAt || !finishedAt) return null;
  const ms = Date.parse(finishedAt) - Date.parse(startedAt);
  if (ms < 1000) return '< 1 s';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}
