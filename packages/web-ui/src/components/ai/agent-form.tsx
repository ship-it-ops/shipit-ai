'use client';

// The agent editor's Definition tab: Identity, Instructions, Model and limits,
// Tools and permissions, Output. Controlled: the editor owns the value and
// saves it; `issues` are the server's validation messages keyed by path.
import { useState, type ReactNode } from 'react';
import { Card, Field, Input, NumberInput, Select, Switch, Textarea } from '@ship-it-ui/ui';
import type { AgentDefinition, AgentLimits, ModelInfo, ToolInfo } from '@/lib/agents-api';
import { GrantsMatrix } from './grants-matrix';

export interface AgentFormValue {
  slug: string;
  name: string;
  description: string;
  enabled: boolean;
  definition: AgentDefinition;
}

// Within the default instance ceilings (ai.limits); the same numbers the
// built-in Graph assistant starts with.
const NEW_AGENT_LIMITS: AgentLimits = {
  maxSteps: 12,
  maxTokens: 200_000,
  timeoutSeconds: 300,
  dailyTokens: 2_000_000,
};

export function newAgentValue(defaultModel: string): AgentFormValue {
  return {
    slug: '',
    name: '',
    description: '',
    enabled: true,
    definition: {
      instructions: '',
      model: defaultModel,
      limits: { ...NEW_AGENT_LIMITS },
      grants: { services: {}, tools: {} },
      output: { schema: null },
    },
  };
}

/** `Incident Triage!` → `incident-triage` (the server's slug rule). */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
}

// The SDK's provider-neutral reasoning levels; the runner ignores anything else.
const EFFORTS = [
  { value: 'default', label: 'Model default' },
  { value: 'minimal', label: 'Minimal' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

const LIMITS: Array<{
  key: keyof AgentLimits;
  label: string;
  hint: string;
  min: number;
  step: number;
}> = [
  {
    key: 'maxSteps',
    label: 'Max steps',
    hint: 'Model calls per run (per question in a chat).',
    min: 1,
    step: 1,
  },
  {
    key: 'maxTokens',
    label: 'Max tokens per run',
    hint: 'Input and output tokens.',
    min: 1000,
    step: 10_000,
  },
  {
    key: 'timeoutSeconds',
    label: 'Timeout (seconds)',
    hint: 'Wall-clock time per run.',
    min: 10,
    step: 30,
  },
  {
    key: 'dailyTokens',
    label: 'Daily tokens',
    hint: 'Across all runs of this agent.',
    min: 1000,
    step: 100_000,
  },
];

function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <Card>
      <div className="flex flex-col gap-4">
        <div>
          <h2 className="text-text m-0 text-[15px] font-semibold">{title}</h2>
          {description && <p className="text-text-muted m-0 mt-1 text-[12px]">{description}</p>}
        </div>
        {children}
      </div>
    </Card>
  );
}

export interface AgentFormProps {
  value: AgentFormValue;
  onChange(value: AgentFormValue): void;
  models: ReadonlyArray<ModelInfo>;
  tools: ReadonlyArray<ToolInfo>;
  /** A new agent picks its slug; an existing one shows it. */
  isNew: boolean;
  readOnly: boolean;
  /** Server validation messages by path (`name`, `definition.limits.maxSteps`, …). */
  issues: Readonly<Record<string, string>>;
}

export function AgentForm({
  value,
  onChange,
  models,
  tools,
  isNew,
  readOnly,
  issues,
}: AgentFormProps) {
  // The slug follows the name until someone edits it by hand.
  const [slugTouched, setSlugTouched] = useState(value.slug !== '');
  const def = value.definition;
  const setDef = (patch: Partial<AgentDefinition>) =>
    onChange({ ...value, definition: { ...def, ...patch } });

  return (
    <div className="flex flex-col gap-4">
      <Section title="Identity">
        <Field label="Name" error={issues.name}>
          {(p) => (
            <Input
              {...p}
              value={value.name}
              disabled={readOnly}
              maxLength={120}
              onChange={(e) => {
                const name = e.target.value;
                onChange({
                  ...value,
                  name,
                  slug: isNew && !slugTouched ? slugify(name) : value.slug,
                });
              }}
            />
          )}
        </Field>
        {isNew ? (
          <Field
            label="Slug"
            hint="Lower-case letters, digits and dashes. It cannot change later."
            error={issues.slug}
          >
            {(p) => (
              <Input
                {...p}
                value={value.slug}
                disabled={readOnly}
                maxLength={63}
                onChange={(e) => {
                  setSlugTouched(true);
                  onChange({ ...value, slug: e.target.value });
                }}
              />
            )}
          </Field>
        ) : (
          <p className="text-text-muted m-0 text-[12px]">
            Slug <span className="text-text font-mono">{value.slug}</span>
          </p>
        )}
        <Field label="Description" error={issues.description}>
          {(p) => (
            <Input
              {...p}
              value={value.description}
              disabled={readOnly}
              maxLength={2000}
              onChange={(e) => onChange({ ...value, description: e.target.value })}
            />
          )}
        </Field>
        {!isNew && (
          <Switch
            label="On: the agent can be run"
            checked={value.enabled}
            disabled={readOnly}
            onCheckedChange={(enabled) => onChange({ ...value, enabled })}
          />
        )}
      </Section>

      <Section
        title="Instructions"
        description="What the agent is for and how it should work. This is the model's system prompt."
      >
        <Field label="Instructions" error={issues['definition.instructions']}>
          {(p) => (
            <Textarea
              {...p}
              rows={10}
              value={def.instructions}
              disabled={readOnly}
              maxLength={50_000}
              onChange={(e) => setDef({ instructions: e.target.value })}
            />
          )}
        </Field>
      </Section>

      <Section
        title="Model and limits"
        description="Limits cannot exceed what this instance allows."
      >
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Model" error={issues['definition.model']}>
            {() => (
              <Select
                aria-label="Model"
                value={def.model}
                disabled={readOnly}
                options={models.map((m) => ({ value: m.key, label: m.label }))}
                onValueChange={(model) => setDef({ model })}
              />
            )}
          </Field>
          <Field
            label="Effort"
            hint="How much the model reasons before answering."
            error={issues['definition.effort']}
          >
            {() => (
              <Select
                aria-label="Effort"
                value={def.effort ?? 'default'}
                disabled={readOnly}
                options={EFFORTS}
                onValueChange={(effort) =>
                  setDef({ effort: effort === 'default' ? undefined : effort })
                }
              />
            )}
          </Field>
          {LIMITS.map((limit) => (
            <Field
              key={limit.key}
              label={limit.label}
              hint={limit.hint}
              error={issues[`definition.limits.${limit.key}`]}
            >
              {(p) => (
                <NumberInput
                  id={p.id}
                  aria-describedby={p['aria-describedby']}
                  aria-invalid={p['aria-invalid']}
                  value={def.limits[limit.key]}
                  min={limit.min}
                  step={limit.step}
                  disabled={readOnly}
                  onValueChange={(n) => setDef({ limits: { ...def.limits, [limit.key]: n } })}
                />
              )}
            </Field>
          ))}
        </div>
      </Section>

      <Section
        title="Tools and permissions"
        description="What the agent may do, per service and effect. Expand a service to set single tools."
      >
        <GrantsMatrix
          grants={def.grants}
          tools={tools}
          disabled={readOnly}
          onChange={(grants) => setDef({ grants })}
        />
        {issues['definition.grants'] && (
          <p className="text-err m-0 text-[12px]">{issues['definition.grants']}</p>
        )}
      </Section>

      <Section title="Output">
        <p className="text-text-muted m-0 text-[13px]">
          The agent answers in text. Structured output (a JSON schema the answer must match) arrives
          with workflows, which are what consume it.
        </p>
      </Section>
    </div>
  );
}
