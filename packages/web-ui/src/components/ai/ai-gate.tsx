'use client';

// Every AI page except MCP Access sits behind this: with agent features not
// (fully) set up, the page is replaced by what is missing, from
// GET /api/ai/status. Editing definitions needs the database only; anything
// that runs an agent also needs a model and a runner.
import type { ReactNode } from 'react';
import { Button, EmptyState, Spinner, StatusDot } from '@ship-it-ui/ui';
import { IconGlyph } from '@ship-it-ui/icons';
import type { AiCheck, AiCheckName } from '@/lib/agents-api';
import { useAiStatus } from '@/lib/hooks/use-agents';

const CHECK_TITLE: Record<AiCheckName, string> = {
  enabled: 'Agent features',
  database: 'Database',
  schema: 'Database schema',
  models: 'Models',
  runner: 'Agent runner',
};

export function AiUnavailable({ checks }: { checks: ReadonlyArray<AiCheck> }) {
  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4 p-6">
      <header>
        <h1 className="text-text text-[22px] font-semibold tracking-tight">
          Agents are not available yet
        </h1>
        <p className="text-text-muted mt-1 text-[13px]">
          This server is missing something agents need. An admin can fix the items marked below;
          this page notices on its own when they are in place.
        </p>
      </header>
      <ul className="border-border rounded-base m-0 flex list-none flex-col divide-y border p-0">
        {checks.map((check) => (
          <li key={check.name} className="flex items-start gap-3 px-4 py-3 text-[13px]">
            <StatusDot state={check.ok ? 'ok' : 'err'} className="mt-[5px]" />
            <div className="flex flex-col">
              <span className="text-text font-medium">{CHECK_TITLE[check.name] ?? check.name}</span>
              <span className="text-text-muted">{check.detail}</span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function AiGate({ need, children }: { need: 'definitions' | 'runs'; children: ReactNode }) {
  const status = useAiStatus();
  if (status.isPending) {
    return (
      <div className="grid place-items-center p-12">
        <Spinner label="Checking agent features" />
      </div>
    );
  }
  if (status.isError) {
    return (
      <div className="mx-auto max-w-2xl p-6">
        <EmptyState
          titleAs="h1"
          icon={<IconGlyph name="warn" />}
          title="Could not check agent features"
          description="The server did not answer. It may be restarting."
          action={<Button onClick={() => void status.refetch()}>Try again</Button>}
        />
      </div>
    );
  }
  const ok = need === 'runs' ? status.data.available : status.data.definitionsAvailable;
  return ok ? <>{children}</> : <AiUnavailable checks={status.data.checks} />;
}
