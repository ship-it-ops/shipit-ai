'use client';

// The agent editor's Triggers tab: what starts this agent without a person.
import { useState } from 'react';
import Link from 'next/link';
import { useQueryClient } from '@tanstack/react-query';
import { Banner, Button, DataTable, Dialog, EmptyState, Spinner, Switch } from '@ship-it-ui/ui';
import { IconGlyph } from '@ship-it-ui/icons';
import {
  AgentApiError,
  deleteTrigger,
  rotateTriggerSecret,
  updateTrigger,
  webhookUrl,
  type Agent,
  type Trigger,
  type TriggerFiring,
} from '@/lib/agents-api';
import { useAgents, useTriggers } from '@/lib/hooks/use-agents';
import { RESULT_OPTIONS, TriggerDialog, WRITE_OPTIONS } from './trigger-dialog';

const OUTCOMES: Record<TriggerFiring['outcome'], string> = {
  started: 'Started',
  rate_limited: 'Rate limited',
  loop_blocked: 'Loop blocked',
  skipped: 'Skipped',
};

type NewSecret = { url: string; secret: string };

export function AgentTriggers({ agent }: { agent: Agent }) {
  const queryClient = useQueryClient();
  const triggers = useTriggers(agent.id);
  const agents = useAgents({ limit: 200 });
  // `null` closed; `{ trigger: null }` adding one.
  const [editing, setEditing] = useState<{ trigger: Trigger | null } | null>(null);
  const [deleting, setDeleting] = useState<Trigger | null>(null);
  const [replacing, setReplacing] = useState<Trigger | null>(null);
  // Held here only, never in the query cache, and dropped with the panel.
  const [newSecret, setNewSecret] = useState<NewSecret | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const listKey = ['triggers', 'list', agent.id];
  const reload = () => queryClient.invalidateQueries({ queryKey: listKey });

  // The answer's revision is what the next change must send, before the reload is back.
  // Never its secret: that stays out of the query cache.
  const remember = ({ secret: _secret, ...saved }: Trigger & { secret?: string }) =>
    queryClient.setQueryData<{ items: Trigger[] }>(
      listKey,
      (old) =>
        old && {
          ...old,
          items: old.items.map((t) =>
            t.id === saved.id ? { ...saved, lastFiring: t.lastFiring } : t,
          ),
        },
    );

  // One change to a stored trigger; the list is read again however it ends.
  const act = async (id: string, change: () => Promise<void>) => {
    setBusy(id);
    setError(null);
    try {
      await change();
    } catch (err) {
      setError(
        err instanceof AgentApiError && err.code === 'VERSION_CONFLICT'
          ? 'This trigger was changed by someone else. The list has been reloaded.'
          : err instanceof Error
            ? err.message
            : String(err),
      );
    }
    await reload();
    setBusy(null);
  };

  const showSecret = (saved: Trigger & { secret?: string }) => {
    if (saved.secret) setNewSecret({ url: webhookUrl(saved)!, secret: saved.secret });
  };

  // Not on `isError` alone: a failed reload must not take a new secret off screen.
  const replaceSecret = (trigger: Trigger) =>
    void act(trigger.id, async () => {
      const saved = await rotateTriggerSecret(trigger.id, trigger.revision);
      remember(saved);
      setReplacing(null);
      showSecret(saved);
    }).then(() => setReplacing(null));

  if (!triggers.data) {
    return triggers.isError ? (
      <Banner tone="err">{triggers.error.message}</Banner>
    ) : (
      <Spinner label="Loading triggers" />
    );
  }

  const nameOf = (id: string) => agents.data?.items.find((a) => a.id === id)?.name ?? id;
  const describe = (trigger: Trigger): string => {
    const { config } = trigger;
    if (trigger.kind === 'schedule') {
      return `Every schedule: ${String(config.cron)} (${String(config.timezone)})`;
    }
    if (trigger.kind === 'webhook') return 'A webhook is delivered';
    const result = RESULT_OPTIONS.find((o) => o.value === config.on)?.label ?? 'succeeds';
    return `${nameOf(String(config.sourceId))} ${result}`;
  };

  return (
    <div className="flex flex-col gap-3">
      {agent.publishedVersion === null && (
        <Banner tone="warn" icon={<IconGlyph name="warn" />}>
          Triggers run the published version. Publish the draft before a trigger can start a run.
        </Banner>
      )}
      {triggers.isError && <Banner tone="err">{triggers.error.message}</Banner>}
      {error && (
        <Banner tone="err">
          <span className="min-w-0 [overflow-wrap:anywhere]">{error}</span>
        </Banner>
      )}
      <div className="flex justify-end">
        <Button size="sm" variant="outline" onClick={() => setEditing({ trigger: null })}>
          Add trigger
        </Button>
      </div>
      <DataTable<Trigger>
        data={triggers.data}
        rowKey={(t) => t.id}
        caption="Triggers"
        columns={[
          {
            key: 'when',
            header: 'Starts when',
            cell: (t) => {
              const url = webhookUrl(t);
              return (
                <div className="flex min-w-0 flex-col gap-1">
                  <span>{describe(t)}</span>
                  {url && <WebhookUrl url={url} />}
                </div>
              );
            },
          },
          {
            key: 'writes',
            header: 'Writes',
            cell: (t) => WRITE_OPTIONS.find((o) => o.value === t.writePolicy)?.label,
          },
          {
            key: 'fired',
            header: 'Last fired',
            cell: (t) => <LastFiring firing={t.lastFiring ?? null} />,
          },
          {
            key: 'on',
            header: 'On',
            cell: (t) => (
              <Switch
                aria-label={`On: ${describe(t)}`}
                checked={t.enabled}
                disabled={busy !== null}
                onCheckedChange={(enabled) =>
                  void act(t.id, async () => {
                    remember(await updateTrigger(t.id, t.revision, { enabled }));
                  })
                }
              />
            ),
          },
          {
            key: 'actions',
            header: <span className="sr-only">Actions</span>,
            cell: (t) => (
              <div className="flex flex-wrap justify-end gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Edit: ${describe(t)}`}
                  disabled={busy !== null}
                  onClick={() => setEditing({ trigger: t })}
                >
                  Edit
                </Button>
                {t.kind === 'webhook' && (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Replace secret: ${describe(t)}`}
                    disabled={busy !== null}
                    onClick={() => setReplacing(t)}
                  >
                    Replace secret
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Delete: ${describe(t)}`}
                  disabled={busy !== null}
                  onClick={() => setDeleting(t)}
                >
                  Delete
                </Button>
              </div>
            ),
          },
        ]}
        emptyState={
          <EmptyState
            icon={<IconGlyph name="workflow" />}
            title="No triggers yet"
            description="Start this agent on a schedule, from a webhook, or when another agent finishes."
          />
        }
      />

      {editing && (
        <TriggerDialog
          agent={agent}
          trigger={editing.trigger}
          open
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            setEditing(null);
            setError(null);
            remember(saved);
            showSecret(saved);
            void reload();
          }}
        />
      )}
      {deleting && (
        <Dialog
          open
          onOpenChange={(open) => !open && setDeleting(null)}
          title="Delete trigger?"
          description={describe(deleting)}
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setDeleting(null)}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="sm"
                loading={busy === deleting.id}
                disabled={busy !== null}
                onClick={() =>
                  void act(deleting.id, () => deleteTrigger(deleting.id, deleting.revision)).then(
                    () => setDeleting(null),
                  )
                }
              >
                Delete
              </Button>
            </div>
          }
        />
      )}
      {replacing && (
        <Dialog
          open
          // Stays while the answer is on its way, so the new secret has a tab to show on.
          onOpenChange={(open) => !open && busy === null && setReplacing(null)}
          title="Replace this webhook's secret?"
          description="Senders using the current secret are refused from the moment you replace it, until they switch to the new one."
          footer={
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={() => setReplacing(null)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="sm"
                loading={busy === replacing.id}
                disabled={busy !== null}
                onClick={() => replaceSecret(replacing)}
              >
                Replace secret
              </Button>
            </div>
          }
        />
      )}
      {newSecret && <SecretPanel {...newSecret} onDone={() => setNewSecret(null)} />}
    </div>
  );
}

function LastFiring({ firing }: { firing: TriggerFiring | null }) {
  if (!firing) return <span className="text-text-muted">Never</span>;
  const outcome = OUTCOMES[firing.outcome];
  return (
    <div className="flex flex-col gap-1">
      <span className="text-text-muted">{new Date(firing.firedAt).toLocaleString()}</span>
      {firing.outcome === 'started' && firing.runId ? (
        <Link href={`/ai/runs/${firing.runId}`} className="text-accent hover:underline">
          {outcome}
        </Link>
      ) : (
        <span>{outcome}</span>
      )}
      {firing.outcome !== 'started' && firing.detail && (
        <span className="text-text-muted text-[12px]">{firing.detail}</span>
      )}
    </div>
  );
}

function WebhookUrl({ url }: { url: string }) {
  return (
    <span className="flex items-center gap-2">
      <code className="text-text-muted font-mono text-[11px] [overflow-wrap:anywhere]">{url}</code>
      <CopyButton value={url} label="Copy webhook URL" />
    </span>
  );
}

const COPY_FAILED = 'Copy failed. Select the text and copy it.';

function CopyButton({ value, label }: { value: string; label: string }) {
  const [outcome, setOutcome] = useState<'copied' | 'failed' | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setOutcome('copied');
    } catch {
      // No clipboard outside a secure context, or the browser refused: the text is there to select.
      setOutcome('failed');
    }
  };
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        aria-label={label}
        icon={<IconGlyph name={outcome === 'copied' ? 'check' : 'copy'} />}
        onClick={() => void copy()}
      >
        {outcome === 'copied' ? 'Copied' : outcome === 'failed' ? COPY_FAILED : 'Copy'}
      </Button>
      {/* The button's name stays fixed, so a screen reader hears the outcome here. */}
      <span role="status" className="sr-only">
        {outcome === 'copied' ? 'Copied.' : outcome === 'failed' ? COPY_FAILED : ''}
      </span>
    </>
  );
}

// Closes with its own button only: the secret cannot be read again.
function SecretPanel({ url, secret, onDone }: NewSecret & { onDone: () => void }) {
  return (
    <Dialog
      open
      title="Webhook secret"
      description="Copy this secret now. It is not shown again."
      width={620}
      footer={
        <Button size="sm" onClick={onDone}>
          Done
        </Button>
      }
    >
      <dl className="m-0 flex flex-col gap-3 text-[12px]">
        <div>
          <dt className="text-text-muted">URL</dt>
          <dd className="m-0 flex items-center gap-2">
            <span className="font-mono [overflow-wrap:anywhere] select-all">{url}</span>
            <CopyButton value={url} label="Copy webhook URL" />
          </dd>
        </div>
        <div>
          <dt className="text-text-muted">Secret</dt>
          <dd className="m-0 flex items-center gap-2">
            <span className="font-mono [overflow-wrap:anywhere] select-all">{secret}</span>
            <CopyButton value={secret} label="Copy webhook secret" />
          </dd>
        </div>
        <div>
          <dt className="text-text-muted">Headers the sender sets</dt>
          <dd className="m-0 font-mono [overflow-wrap:anywhere]">
            {'X-ShipIt-Signature: sha256=<hex HMAC-SHA256 of the raw body, keyed with this secret>'}
          </dd>
          <dd className="m-0 font-mono [overflow-wrap:anywhere]">
            {'X-ShipIt-Delivery: <a unique id per delivery, optional>'}
          </dd>
        </div>
      </dl>
    </Dialog>
  );
}
