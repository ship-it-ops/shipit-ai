'use client';

import { AgentsList } from '@/components/ai/agents-list';
import { AiGate } from '@/components/ai/ai-gate';

export default function AgentsPage() {
  return (
    <AiGate need="definitions">
      <AgentsList />
    </AiGate>
  );
}
