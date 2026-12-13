'use client';

import { AiGate } from '@/components/ai/ai-gate';
import { AskView } from '@/components/ai/ask-view';

export default function AskPage() {
  return (
    <AiGate need="runs">
      <AskView />
    </AiGate>
  );
}
