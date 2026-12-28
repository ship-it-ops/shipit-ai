'use client';

import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { hasCapability, useCurrentUser } from '@/lib/current-user';
import {
  fetchAiStatus,
  fetchModels,
  fetchTools,
  getAgent,
  getRun,
  getRunMessages,
  listAgents,
  listAgentVersions,
  listApprovals,
  listRuns,
  listTriggers,
  type ApprovalStatus,
  type RunStatus,
} from '@/lib/agents-api';

// Prerequisites change rarely but matter the moment they do (a runner coming
// up, a migration landing): poll gently while an AI page is open.
export function useAiStatus(enabled = true) {
  return useQuery({
    enabled,
    queryKey: ['ai', 'status'],
    queryFn: fetchAiStatus,
    refetchInterval: 30_000,
    retry: false,
  });
}

export function useModels(enabled = true) {
  return useQuery({ queryKey: ['ai', 'models'], queryFn: fetchModels, enabled, staleTime: 60_000 });
}

export function useTools(enabled = true) {
  return useQuery({
    queryKey: ['ai', 'tools'],
    queryFn: fetchTools,
    enabled,
    staleTime: 60_000,
    select: (data) => data.tools,
  });
}

export function useAgents(
  opts: { includeArchived?: boolean; limit?: number; enabled?: boolean } = {},
) {
  return useQuery({
    enabled: opts.enabled ?? true,
    queryKey: ['agents', 'list', opts.includeArchived ?? false, opts.limit ?? null],
    queryFn: () => listAgents(opts),
  });
}

export function useAgent(id: string | null) {
  return useQuery({
    queryKey: ['agents', 'detail', id],
    queryFn: () => getAgent(id!),
    enabled: id !== null,
    // The editor holds its own draft; a background refetch must not move the
    // revision under it (a conflict is reported on save instead).
    refetchOnWindowFocus: false,
  });
}

export function useAgentVersions(id: string | null) {
  return useQuery({
    queryKey: ['agents', 'versions', id],
    queryFn: () => listAgentVersions(id!),
    enabled: id !== null,
    select: (data) => data.items,
  });
}

export function useTriggers(agentId: string | null) {
  return useQuery({
    queryKey: ['triggers', 'list', agentId],
    queryFn: () => listTriggers(agentId!),
    enabled: agentId !== null,
    select: (data) => data.items,
  });
}

export function useRuns(filters: {
  agentId?: string;
  status?: RunStatus;
  limit?: number;
  offset?: number;
}) {
  return useQuery({
    queryKey: ['runs', 'list', filters],
    queryFn: () => listRuns(filters),
    // Paging and filtering keep the rows on screen until the next ones arrive.
    placeholderData: keepPreviousData,
    refetchInterval: 10_000,
  });
}

export function useRun(id: string | null) {
  return useQuery({ queryKey: ['runs', 'detail', id], queryFn: () => getRun(id!), enabled: !!id });
}

/**
 * A run's stored transcript and the audit records of its tool calls.
 * `version` is anything that changes when the transcript or a call's status
 * changes (the number of messages the live stream has delivered, the run's
 * status), so the records follow it.
 */
export function useRunTranscript(id: string | null, version: string) {
  return useQuery({
    queryKey: ['runs', 'transcript', id, version],
    queryFn: () => getRunMessages(id!),
    enabled: !!id,
    placeholderData: (previous) => previous,
  });
}

/** Approvals the signed-in person may see, newest first. */
export function useApprovals(
  opts: {
    status?: ApprovalStatus;
    limit?: number;
    offset?: number;
    enabled?: boolean;
    refetchInterval?: number;
  } = {},
) {
  const { enabled = true, refetchInterval, ...filters } = opts;
  return useQuery({
    queryKey: ['approvals', 'list', filters],
    queryFn: () => listApprovals(filters),
    enabled,
    refetchInterval,
    placeholderData: keepPreviousData,
  });
}

/**
 * Whether the signed-in person may decide approvals on an agent's runs, by the
 * server's rule: they hold `approvals:decide` (admins hold everything), or they
 * wrote the agent (`createdBy` is the author's email) and hold `agents:run`.
 */
export function useCanDecide(agentCreatedBy: string | undefined): boolean {
  const user = useCurrentUser();
  if (hasCapability(user, 'approvals:decide')) return true;
  return user.email !== '' && agentCreatedBy === user.email && hasCapability(user, 'agents:run');
}

/**
 * Reloads what a decision changes: the run page's run, its transcript and the
 * approvals list. A live chat reads its run from the stream instead, so only
 * its transcript records and the approvals list change there.
 */
export function useRefreshAfterDecision(runId: string | null): () => void {
  const client = useQueryClient();
  return () => {
    if (runId) {
      void client.invalidateQueries({ queryKey: ['runs', 'transcript', runId] });
      void client.invalidateQueries({ queryKey: ['runs', 'detail', runId] });
    }
    void client.invalidateQueries({ queryKey: ['approvals'] });
  };
}
