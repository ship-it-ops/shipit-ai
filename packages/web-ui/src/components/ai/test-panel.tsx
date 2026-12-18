'use client';

// The editor's right-hand panel: a chat with the agent's saved draft. Draft
// runs are part of editing, so the panel is for people who may write agents.
// Once a conversation is on screen it stays there: a prerequisite that goes
// missing later is listed above it.
import { useState } from 'react';
import { Card } from '@ship-it-ui/ui';
import type { Agent } from '@/lib/agents-api';
import { hasCapability, useCurrentUser } from '@/lib/current-user';
import { useAiStatus } from '@/lib/hooks/use-agents';
import { AgentChat } from './agent-chat';
import { shownChecks } from './ai-gate';

export function TestPanel({ agent }: { agent: Agent }) {
  const user = useCurrentUser();
  const status = useAiStatus();
  const [chatShown, setChatShown] = useState(false);
  const missing =
    status.data && !status.data.available
      ? shownChecks(status.data.checks).filter((c) => !c.ok)
      : [];
  if (agent.enabled && status.data?.available && !chatShown) setChatShown(true);
  if (!hasCapability(user, 'agents:write') || !hasCapability(user, 'agents:run')) return null;

  const missingList = (
    <div className="flex flex-col gap-1 text-[13px]">
      <p className="text-text m-0 font-medium">Agents cannot run on this server yet:</p>
      <ul className="text-text-muted m-0 flex list-disc flex-col gap-1 pl-5">
        {missing.map((check) => (
          <li key={check.name}>{check.detail}</li>
        ))}
      </ul>
    </div>
  );

  return (
    <Card title="Test">
      <div className="flex flex-col gap-4">
        <p className="text-text-muted m-0 text-[12px]">
          Runs the saved draft, not the published version. Save to test your latest changes.
        </p>
        {!agent.enabled ? (
          <p className="text-text-muted m-0 text-[13px]">
            This agent is off. Turn it on to test it.
          </p>
        ) : missing.length > 0 && !chatShown ? (
          missingList
        ) : (
          <>
            {missing.length > 0 && missingList}
            <AgentChat
              key={agent.id}
              agentId={agent.id}
              draft
              draftRevision={agent.revision}
              placeholder="Ask the draft something…"
              emptyText="Nothing yet. Ask a question to see how the draft answers."
              userInitial={user.name?.charAt(0) || undefined}
            />
          </>
        )}
      </div>
    </Card>
  );
}
