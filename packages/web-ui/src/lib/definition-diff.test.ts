import { describe, it, expect } from 'vitest';
import type { AgentDefinition } from './agents-api';
import { definitionDiff } from './definition-diff';

const BASE: AgentDefinition = {
  instructions: 'Answer questions about the catalog.',
  model: 'gemini',
  limits: { maxSteps: 12, maxTokens: 200_000, timeoutSeconds: 300, dailyTokens: 2_000_000 },
  grants: { services: { graph: { read: 'allow', write: 'off', delete: 'off' } }, tools: {} },
  output: { schema: null },
};

describe('definitionDiff', () => {
  it('finds nothing between equal definitions', () => {
    expect(definitionDiff(BASE, structuredClone(BASE))).toEqual([]);
  });

  it('lists every changed field with its before and after', () => {
    const draft: AgentDefinition = {
      ...BASE,
      instructions: 'Answer briefly.',
      model: 'claude',
      effort: 'low',
      limits: { ...BASE.limits, maxSteps: 6 },
    };
    expect(definitionDiff(BASE, draft)).toEqual([
      {
        field: 'Instructions',
        before: 'Answer questions about the catalog.',
        after: 'Answer briefly.',
      },
      { field: 'Model', before: 'gemini', after: 'claude' },
      { field: 'Effort', before: 'default', after: 'low' },
      { field: 'Max steps', before: '12', after: '6' },
    ]);
  });

  it('reports grant changes per service effect and per tool', () => {
    const draft: AgentDefinition = {
      ...BASE,
      grants: {
        services: { graph: { read: 'allow', write: 'ask', delete: 'off' } },
        tools: { 'graph.graph_query': 'off' },
      },
    };
    expect(definitionDiff(BASE, draft)).toEqual([
      { field: 'graph write', before: 'off', after: 'ask' },
      { field: 'graph.graph_query', before: 'service default', after: 'off' },
    ]);
  });

  it('treats a service missing on one side as all off', () => {
    const draft: AgentDefinition = { ...BASE, grants: { services: {}, tools: {} } };
    expect(definitionDiff(BASE, draft)).toEqual([
      { field: 'graph read', before: 'allow', after: 'off' },
    ]);
  });

  it('compares against nothing for a first publish', () => {
    const changes = definitionDiff(null, BASE);
    expect(changes[0]).toEqual({ field: 'Instructions', before: '', after: BASE.instructions });
    expect(changes).toContainEqual({ field: 'graph read', before: 'off', after: 'allow' });
  });
});
