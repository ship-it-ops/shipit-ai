'use client';

// Ask: a chat with a published agent, the built-in Graph assistant by default.
import { useState } from 'react';
import Link from 'next/link';
import { Banner, EmptyState, Select, Spinner } from '@ship-it-ui/ui';
import { IconGlyph } from '@ship-it-ui/icons';
import { useCurrentUser } from '@/lib/current-user';
import { useAgents } from '@/lib/hooks/use-agents';
import { AgentChat } from './agent-chat';

const DEFAULT_AGENT_SLUG = 'graph-assistant';

export function AskView() {
  const user = useCurrentUser();
  const agents = useAgents();
  const [picked, setPicked] = useState<string | null>(null);

  // Ask runs published versions; a draft-only or switched-off agent cannot answer.
  const askable = (agents.data?.items ?? []).filter(
    (a) => a.enabled && a.publishedVersion !== null,
  );
  const agent =
    askable.find((a) => a.id === picked) ??
    askable.find((a) => a.slug === DEFAULT_AGENT_SLUG) ??
    askable[0] ??
    null;

  return (
    <div className="mx-auto flex max-w-[760px] flex-col gap-6 p-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-text text-[22px] font-semibold tracking-tight">Ask</h1>
          <p className="text-text-muted mt-1 text-[13px]">
            {agent?.description ||
              'Ask an agent about your services, owners, pipelines and deployments.'}
          </p>
        </div>
        {askable.length > 1 && agent && (
          <Select
            aria-label="Agent"
            value={agent.id}
            onValueChange={setPicked}
            options={askable.map((a) => ({ value: a.id, label: a.name }))}
          />
        )}
      </header>

      {agents.isPending && <Spinner label="Loading agents" />}
      {agents.isError && <Banner tone="err">{agents.error.message}</Banner>}
      {agents.data && !agent && (
        <EmptyState
          icon={<IconGlyph name="bot" />}
          title="No agent to ask yet"
          description="Ask talks to published agents that are switched on."
          action={
            <Link href="/ai/agents" className="text-accent hover:underline">
              Go to Agents
            </Link>
          }
        />
      )}
      {agent && (
        <AgentChat
          key={agent.id}
          agentId={agent.id}
          placeholder={`Ask ${agent.name}…`}
          emptyText="Answers come from your catalog. Each one shows the tools it used."
          userInitial={user.name?.charAt(0) || undefined}
        />
      )}
    </div>
  );
}
