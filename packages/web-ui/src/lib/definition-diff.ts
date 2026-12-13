// What publishing would change: the draft against the published version,
// field by field, for the publish dialog.
import type { AgentDefinition, AgentLimits, ServiceGrants, ToolEffect } from './agents-api';

export interface DefinitionChange {
  field: string;
  before: string;
  after: string;
}

const LIMIT_LABEL: Record<keyof AgentLimits, string> = {
  maxSteps: 'Max steps',
  maxTokens: 'Max tokens per run',
  timeoutSeconds: 'Timeout (seconds)',
  dailyTokens: 'Daily tokens',
};

const EFFECTS: ToolEffect[] = ['read', 'write', 'delete'];
const OFF: ServiceGrants = { read: 'off', write: 'off', delete: 'off' };

export function definitionDiff(
  published: AgentDefinition | null,
  draft: AgentDefinition,
): DefinitionChange[] {
  const changes: DefinitionChange[] = [];
  const add = (field: string, before: string, after: string) => {
    if (before !== after) changes.push({ field, before, after });
  };

  add('Instructions', published?.instructions ?? '', draft.instructions);
  add('Model', published?.model ?? '', draft.model);
  add('Effort', published ? (published.effort ?? 'default') : '', draft.effort ?? 'default');
  for (const key of Object.keys(LIMIT_LABEL) as Array<keyof AgentLimits>) {
    add(
      LIMIT_LABEL[key],
      published ? String(published.limits[key]) : '',
      String(draft.limits[key]),
    );
  }

  const before = published?.grants ?? { services: {}, tools: {} };
  const services = [
    ...new Set([...Object.keys(before.services), ...Object.keys(draft.grants.services)]),
  ].sort();
  for (const service of services) {
    const was = before.services[service] ?? OFF;
    const now = draft.grants.services[service] ?? OFF;
    for (const effect of EFFECTS) add(`${service} ${effect}`, was[effect], now[effect]);
  }
  const tools = [
    ...new Set([...Object.keys(before.tools), ...Object.keys(draft.grants.tools)]),
  ].sort();
  for (const tool of tools) {
    add(
      tool,
      before.tools[tool] ?? 'service default',
      draft.grants.tools[tool] ?? 'service default',
    );
  }

  add(
    'Output schema',
    published?.output.schema ? JSON.stringify(published.output.schema) : 'none',
    draft.output.schema ? JSON.stringify(draft.output.schema) : 'none',
  );
  return changes;
}
