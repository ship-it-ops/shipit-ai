'use client';

import { useParams } from 'next/navigation';
import { AgentEditor } from '@/components/ai/agent-editor';
import { AiGate } from '@/components/ai/ai-gate';
import { TestPanel } from '@/components/ai/test-panel';

export default function AgentPage() {
  const { id } = useParams<{ id: string }>();
  return (
    <AiGate need="definitions">
      <AgentEditor agentId={id} aside={(agent) => <TestPanel agent={agent} />} />
    </AiGate>
  );
}
