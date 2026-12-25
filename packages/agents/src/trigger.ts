import cronParser from 'cron-parser';
import { z } from 'zod';
import type { RunWritePolicy } from './run-store.js';

export const TRIGGER_KINDS = ['schedule', 'webhook', 'run_completed'] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

export const MAX_INPUT_TEMPLATE = 20_000;

function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

// Five fields only: cron-parser also reads a sixth (seconds), which is not offered.
function isCron(cron: string, tz: string): boolean {
  if (cron.trim().split(/\s+/).length !== 5) return false;
  try {
    // next() throws for a date that never comes, such as 31 February.
    cronParser.parseExpression(cron, { tz }).next();
    return true;
  } catch {
    return false;
  }
}

const scheduleConfigSchema = z
  .strictObject({
    cron: z.string(),
    timezone: z.string().default('UTC'),
  })
  .superRefine(({ cron, timezone }, ctx) => {
    // The cron is read in the zone, so an unknown zone is reported on its own.
    if (!isTimeZone(timezone)) {
      ctx.addIssue({
        code: 'custom',
        path: ['timezone'],
        message: `"${timezone}" is not a known time zone.`,
      });
    } else if (!isCron(cron, timezone)) {
      ctx.addIssue({
        code: 'custom',
        path: ['cron'],
        message: 'cron is five fields: minute, hour, day of month, month, day of week.',
      });
    }
  });

const webhookConfigSchema = z.strictObject({});

const runCompletedConfigSchema = z.strictObject({
  sourceKind: z.literal('agent').default('agent'),
  sourceId: z.uuid(),
  on: z.enum(['succeeded', 'failed', 'any']).default('succeeded'),
});

export type ScheduleConfig = z.infer<typeof scheduleConfigSchema>;
export type WebhookConfig = Record<string, never>;
export type RunCompletedConfig = z.infer<typeof runCompletedConfigSchema>;
export type TriggerConfig = ScheduleConfig | WebhookConfig | RunCompletedConfig;

export interface TriggerDraft {
  kind: TriggerKind;
  config: TriggerConfig;
  inputTemplate: string | null;
  writePolicy: RunWritePolicy;
  enabled: boolean;
}

export interface TriggerIssue {
  /** Dot path into the trigger, e.g. 'config.cron'. */
  path: string;
  code: 'INVALID';
  message: string;
}

export type ParseTriggerResult =
  { ok: true; trigger: TriggerDraft } | { ok: false; issues: TriggerIssue[] };

const commonShape = {
  inputTemplate: z
    .string()
    .max(MAX_INPUT_TEMPLATE)
    .refine((template) => template.trim() !== '', {
      message: 'A template cannot be blank; leave it out to use the default.',
    })
    .nullable()
    .default(null),
  writePolicy: z.enum(['as_granted', 'always_ask']).optional(),
  enabled: z.boolean().default(true),
};

const triggerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('schedule'), config: scheduleConfigSchema, ...commonShape }),
  z.strictObject({ kind: z.literal('webhook'), config: webhookConfigSchema, ...commonShape }),
  z.strictObject({
    kind: z.literal('run_completed'),
    config: runCompletedConfigSchema,
    ...commonShape,
  }),
]);

/** A webhook's input comes from outside, so its writes wait for a person. */
export function defaultWritePolicy(kind: TriggerKind): RunWritePolicy {
  return kind === 'webhook' ? 'always_ask' : 'as_granted';
}

// Zod reports unknown keys on the object that holds them; name each key instead.
function toIssues(issue: z.core.$ZodIssue): TriggerIssue[] {
  const paths =
    issue.code === 'unrecognized_keys'
      ? issue.keys.map((key) => [...issue.path, key])
      : [issue.path];
  return paths.map((path) => ({ path: path.join('.'), code: 'INVALID', message: issue.message }));
}

export function parseTriggerDraft(input: unknown): ParseTriggerResult {
  const result = triggerSchema.safeParse(input);
  if (!result.success) return { ok: false, issues: result.error.issues.flatMap(toIssues) };
  const { writePolicy, ...trigger } = result.data;
  return {
    ok: true,
    trigger: { ...trigger, writePolicy: writePolicy ?? defaultWritePolicy(trigger.kind) },
  };
}
