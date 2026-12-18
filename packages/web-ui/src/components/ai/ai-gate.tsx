'use client';

// Every AI page except MCP Access sits behind this: with agent features not
// (fully) set up, the page is replaced by what is missing, from
// GET /api/ai/status. Editing definitions needs the database only; anything
// that runs an agent also needs a model and a runner. Once the page has been
// shown, later checks only add a notice above it: replacing it would throw away
// what the person has typed or the conversation on screen.
import { useState, type ReactNode } from 'react';
import { Banner, Button, EmptyState, Spinner, StatusDot } from '@ship-it-ui/ui';
import { IconGlyph } from '@ship-it-ui/icons';
import type { AiCheck, AiCheckName } from '@/lib/agents-api';
import { useAiStatus } from '@/lib/hooks/use-agents';

const CHECK_TITLE: Record<AiCheckName, string> = {
  enabled: 'Agent features',
  database: 'Database',
  schema: 'Database schema',
  models: 'Models',
  runner: 'Agent runner',
  key: 'Platform key',
};

// Optional checks do not make agents unavailable; only what needs one reads it.
export const shownChecks = (checks: ReadonlyArray<AiCheck>) => checks.filter((c) => !c.optional);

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
        {shownChecks(checks).map((check) => (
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
  const ok =
    status.data !== undefined &&
    (need === 'runs' ? status.data.available : status.data.definitionsAvailable);
  const [shown, setShown] = useState(false);
  if (ok && !shown) setShown(true);

  if (ok || shown) {
    const missing = status.data && !ok ? shownChecks(status.data.checks).filter((c) => !c.ok) : [];
    return (
      <>
        {status.isError ? (
          <div className="px-6 pt-4">
            <Banner tone="warn">
              Could not re-check agent features. The server did not answer; it may be restarting.
            </Banner>
          </div>
        ) : missing.length > 0 ? (
          <div className="px-6 pt-4">
            <Banner tone="warn">
              <div className="flex flex-col gap-1">
                <span>Agents are not fully available right now:</span>
                <ul className="m-0 flex list-disc flex-col gap-1 pl-5">
                  {missing.map((check) => (
                    <li key={check.name}>{check.detail}</li>
                  ))}
                </ul>
              </div>
            </Banner>
          </div>
        ) : null}
        {children}
      </>
    );
  }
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
  return <AiUnavailable checks={status.data.checks} />;
}
