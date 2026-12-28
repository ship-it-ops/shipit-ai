'use client';

// The Activity page (/ai/activity): every agent's runs and the tool calls
// waiting for a person, in two tabs.
import { Tab, Tabs, TabsContent, TabsList } from '@ship-it-ui/ui';
import { useApprovals } from '@/lib/hooks/use-agents';
import { ApprovalsList } from './approvals-list';
import { RunsList } from './runs-list';

export function ActivityView() {
  const waiting = useApprovals({ status: 'pending', limit: 1 });
  const count = waiting.data?.total ?? 0;
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6 p-6">
      <header>
        <h1 className="text-text text-[22px] font-semibold tracking-tight">Activity</h1>
        <p className="text-text-muted mt-1 text-[13px]">
          Every agent&apos;s runs, newest first, and the tool calls waiting for approval.
        </p>
      </header>
      <Tabs defaultValue="runs" variant="pill">
        <TabsList className="w-fit">
          <Tab value="runs">Runs</Tab>
          <Tab value="approvals">{count > 0 ? `Approvals (${count})` : 'Approvals'}</Tab>
        </TabsList>
        <TabsContent value="runs" className="mt-4">
          <RunsList />
        </TabsContent>
        <TabsContent value="approvals" className="mt-4">
          <ApprovalsList />
        </TabsContent>
      </Tabs>
    </div>
  );
}
