'use client';

import { AiGate } from '@/components/ai/ai-gate';
import { RunsList } from '@/components/ai/runs-list';

export default function ActivityPage() {
  return (
    <AiGate need="definitions">
      <RunsList />
    </AiGate>
  );
}
