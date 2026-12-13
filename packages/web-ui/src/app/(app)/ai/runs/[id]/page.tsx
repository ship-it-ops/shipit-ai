'use client';

import { useParams } from 'next/navigation';
import { AiGate } from '@/components/ai/ai-gate';
import { RunView } from '@/components/ai/run-view';

export default function RunPage() {
  const { id } = useParams<{ id: string }>();
  return (
    <AiGate need="definitions">
      <RunView runId={id} />
    </AiGate>
  );
}
