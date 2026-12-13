'use client';

import { AgentEditor } from '@/components/ai/agent-editor';
import { AiGate } from '@/components/ai/ai-gate';

export default function NewAgentPage() {
  return (
    <AiGate need="definitions">
      <AgentEditor agentId={null} />
    </AiGate>
  );
}
