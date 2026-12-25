'use client';

// Adds or edits one trigger of an agent. The kind is chosen once; an edit
// sends only the fields that changed.
import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Banner,
  Button,
  Dialog,
  Field,
  Input,
  Radio,
  RadioGroup,
  Select,
  Textarea,
} from '@ship-it-ui/ui';
import {
  AgentApiError,
  createTrigger,
  updateTrigger,
  type Agent,
  type Trigger,
  type TriggerInput,
  type TriggerKind,
  type WritePolicy,
} from '@/lib/agents-api';
import { useAgents, useAiStatus } from '@/lib/hooks/use-agents';

export interface TriggerDialogProps {
  agent: Agent;
  /** The trigger being edited; null to add one. */
  trigger: Trigger | null;
  open: boolean;
  onClose: () => void;
  onSaved: (saved: Trigger & { secret?: string }) => void;
}

type RunResult = 'succeeded' | 'failed' | 'any';

const KINDS: Array<{ value: TriggerKind; label: string }> = [
  { value: 'schedule', label: 'On a schedule' },
  { value: 'webhook', label: 'From a webhook' },
  { value: 'run_completed', label: 'After another agent' },
];

export const RESULT_OPTIONS: Array<{ value: RunResult; label: string }> = [
  { value: 'succeeded', label: 'succeeds' },
  { value: 'failed', label: 'fails' },
  { value: 'any', label: 'finishes' },
];

export const WRITE_OPTIONS: Array<{ value: WritePolicy; label: string }> = [
  { value: 'as_granted', label: 'As granted' },
  { value: 'always_ask', label: 'Always ask first' },
];

const PLACEHOLDERS: Record<TriggerKind, { name: string; meaning: string }> = {
  schedule: { name: '{{ schedule.firedAt }}', meaning: 'the time it fired' },
  webhook: { name: '{{ body }}', meaning: 'the body that was delivered' },
  run_completed: {
    name: '{{ run.output }}',
    meaning: 'the other run’s answer, and {{ run.error.message }} for why it failed',
  },
};

const FIELDS = new Set(['config.cron', 'config.timezone', 'config.sourceId', 'inputTemplate']);

// A webhook's input comes from outside, so its writes wait for a person.
const defaultWrites = (kind: TriggerKind): WritePolicy =>
  kind === 'webhook' ? 'always_ask' : 'as_granted';

const text = (value: unknown, fallback: string) => (typeof value === 'string' ? value : fallback);

export function TriggerDialog({ agent, trigger, open, onClose, onSaved }: TriggerDialogProps) {
  const queryClient = useQueryClient();
  const agents = useAgents({ limit: 200 });
  const status = useAiStatus();

  const initial = {
    cron: text(trigger?.config.cron, ''),
    timezone: text(trigger?.config.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone),
    sourceId: text(trigger?.config.sourceId, ''),
    on: text(trigger?.config.on, 'succeeded') as RunResult,
    inputTemplate: trigger?.inputTemplate ?? '',
  };
  const [kind, setKind] = useState<TriggerKind>(trigger?.kind ?? 'schedule');
  const [value, setValue] = useState(initial);
  // Follows the kind until someone picks one.
  const [chosenWrites, setChosenWrites] = useState<WritePolicy | null>(
    trigger?.writePolicy ?? null,
  );
  const writePolicy = chosenWrites ?? defaultWrites(kind);
  const [issues, setIssues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);

  const change = (patch: Partial<typeof initial>) => {
    setValue((current) => ({ ...current, ...patch }));
    setIssues({});
    setError(null);
  };

  const keyCheck = status.data?.checks.find((check) => check.name === 'key');
  const noWebhook = trigger === null && keyCheck !== undefined && !keyCheck.ok;

  const others = (agents.data?.items ?? []).filter((a) => a.id !== agent.id && !a.archivedAt);
  const sources = others.map((a) => ({ value: a.id, label: a.name }));
  // A source that has since been archived still has to show.
  if (initial.sourceId && !others.some((a) => a.id === initial.sourceId)) {
    sources.push({ value: initial.sourceId, label: initial.sourceId });
  }

  const config = (): Record<string, unknown> => {
    if (kind === 'schedule') return { cron: value.cron, timezone: value.timezone };
    if (kind === 'run_completed') return { sourceId: value.sourceId, on: value.on };
    return {};
  };
  const template = value.inputTemplate.trim() === '' ? null : value.inputTemplate;

  // Only what changed: sending the rest back could undo someone else's change,
  // and a config is checked again, which fails once its source is archived.
  const changes = (stored: Trigger): Partial<Omit<TriggerInput, 'kind'>> => {
    const configChanged =
      value.cron !== initial.cron ||
      value.timezone !== initial.timezone ||
      value.sourceId !== initial.sourceId ||
      value.on !== initial.on;
    return {
      ...(configChanged && { config: config() }),
      ...(template !== stored.inputTemplate && { inputTemplate: template }),
      ...(writePolicy !== stored.writePolicy && { writePolicy }),
    };
  };

  const failed = (err: unknown) => {
    if (err instanceof AgentApiError && err.code === 'VERSION_CONFLICT') {
      setConflict(true);
      void queryClient.invalidateQueries({ queryKey: ['triggers', 'list', agent.id] });
      return;
    }
    const all = err instanceof AgentApiError ? (err.issues ?? []) : [];
    const placed = all.filter((issue) => FIELDS.has(issue.path));
    setIssues(Object.fromEntries(placed.map((issue) => [issue.path, issue.message])));
    // What no field shows is said above the form.
    if (placed.length === 0 || placed.length < all.length) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const patch = trigger && changes(trigger);
    if (patch && Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const saved =
        trigger && patch
          ? await updateTrigger(trigger.id, trigger.revision, patch)
          : await createTrigger(agent.id, {
              kind,
              config: config(),
              inputTemplate: template,
              writePolicy,
            });
      onSaved(saved);
    } catch (err) {
      failed(err);
    } finally {
      setSaving(false);
    }
  };

  const placeholder = PLACEHOLDERS[kind];

  return (
    <Dialog
      open={open}
      // Closing while the answer is on its way would lose a new secret.
      onOpenChange={(next) => !next && !saving && onClose()}
      title={trigger ? 'Edit trigger' : 'New trigger'}
      width={560}
    >
      <form className="flex flex-col gap-4" onSubmit={(e) => void submit(e)}>
        {conflict && (
          <Banner tone="warn">
            This trigger was changed by someone else. The list has been reloaded; close this and
            edit it again.
          </Banner>
        )}
        {error && (
          <Banner tone="err">
            <span className="min-w-0 [overflow-wrap:anywhere]">{error}</span>
          </Banner>
        )}
        <RadioGroup
          aria-label="Starts"
          className="flex flex-col gap-2"
          value={kind}
          onValueChange={(next) => {
            setKind(next as TriggerKind);
            setIssues({});
            setError(null);
          }}
        >
          {KINDS.map((option) => {
            const blocked = option.value === 'webhook' && noWebhook;
            return (
              <div key={option.value} className="flex flex-col gap-1">
                <Radio
                  value={option.value}
                  label={option.label}
                  disabled={trigger !== null || blocked}
                  aria-describedby={blocked ? 'trigger-webhook-blocked' : undefined}
                />
                {blocked && (
                  <p id="trigger-webhook-blocked" className="text-text-muted m-0 pl-6 text-[11px]">
                    {keyCheck?.detail}
                  </p>
                )}
              </div>
            );
          })}
        </RadioGroup>

        {kind === 'schedule' && (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
              label="Cron"
              hint="Minute, hour, day of month, month, day of week."
              error={issues['config.cron']}
            >
              {(p) => (
                <Input
                  {...p}
                  value={value.cron}
                  placeholder="0 9 * * 1"
                  onChange={(e) => change({ cron: e.target.value })}
                />
              )}
            </Field>
            <Field label="Time zone" error={issues['config.timezone']}>
              {(p) => (
                <Input
                  {...p}
                  value={value.timezone}
                  onChange={(e) => change({ timezone: e.target.value })}
                />
              )}
            </Field>
          </div>
        )}
        {kind === 'run_completed' && (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Agent" error={issues['config.sourceId']}>
              {() => (
                <Select
                  aria-label="Agent"
                  placeholder="Choose an agent"
                  value={value.sourceId}
                  options={sources}
                  onValueChange={(sourceId) => change({ sourceId })}
                />
              )}
            </Field>
            <Field label="When it">
              {() => (
                <Select
                  aria-label="When it"
                  value={value.on}
                  options={RESULT_OPTIONS}
                  onValueChange={(on) => change({ on: on as RunResult })}
                />
              )}
            </Field>
          </div>
        )}

        <Field
          label="Input"
          hint={`Optional. What the agent is told; ${placeholder.name} stands for ${placeholder.meaning}.`}
          error={issues.inputTemplate}
        >
          {(p) => (
            <Textarea
              {...p}
              rows={4}
              maxLength={20_000}
              value={value.inputTemplate}
              onChange={(e) => change({ inputTemplate: e.target.value })}
            />
          )}
        </Field>
        <Field label="Writes" hint="What happens when a run it started wants to change something.">
          {() => (
            <Select
              aria-label="Writes"
              value={writePolicy}
              options={WRITE_OPTIONS}
              onValueChange={(next) => setChosenWrites(next as WritePolicy)}
            />
          )}
        </Field>

        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            loading={saving}
            disabled={saving || conflict || (kind === 'run_completed' && !value.sourceId)}
          >
            {trigger ? 'Save trigger' : 'Create trigger'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
