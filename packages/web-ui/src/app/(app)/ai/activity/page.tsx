'use client';

import { AiGate } from '@/components/ai/ai-gate';
import { ActivityView } from '@/components/ai/activity-view';

export default function ActivityPage() {
  return (
    <AiGate need="definitions">
      <ActivityView />
    </AiGate>
  );
}
