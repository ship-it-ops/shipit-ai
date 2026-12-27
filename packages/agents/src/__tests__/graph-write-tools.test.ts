import { describe, it, expect } from 'vitest';
import { GRAPH_WRITE_TOOLS } from '../graph-write-tools.js';

const tool = (id: string) => GRAPH_WRITE_TOOLS.find((t) => t.id === id)!;

describe('GRAPH_WRITE_TOOLS', () => {
  it('describes the four tools with their service and effect', () => {
    expect(GRAPH_WRITE_TOOLS.map((t) => [t.id, t.service, t.effect])).toEqual([
      ['graph.set_property', 'graph', 'write'],
      ['graph.revert_property', 'graph', 'write'],
      ['graph.add_relation', 'graph', 'write'],
      ['graph.remove_relation', 'graph', 'delete'],
    ]);
    for (const t of GRAPH_WRITE_TOOLS) {
      expect(t.inputSchema).toMatchObject({ type: 'object' });
      expect(t.inputSchema).not.toHaveProperty('$schema');
    }
  });

  it('accepts a set_property call with and without evidence', () => {
    const { schema } = tool('graph.set_property');
    expect(schema.safeParse({ entityId: 'a', propertyKey: 'tier', value: 'gold' }).success).toBe(
      true,
    );
    expect(
      schema.safeParse({ entityId: 'a', propertyKey: 'tier', value: 'gold', evidence: 'doc' })
        .success,
    ).toBe(true);
  });

  it('refuses a value that is not text', () => {
    const { schema } = tool('graph.set_property');
    for (const value of [3, true, null, ['a'], { a: 1 }, '']) {
      expect(schema.safeParse({ entityId: 'a', propertyKey: 'tier', value }).success).toBe(false);
    }
    expect(
      schema.safeParse({ entityId: 'a', propertyKey: 'tier', value: 'x'.repeat(10_001) }).success,
    ).toBe(false);
  });

  it('refuses an unknown key', () => {
    for (const t of GRAPH_WRITE_TOOLS) {
      const valid: Record<string, unknown> = t.id.endsWith('property')
        ? { entityId: 'a', propertyKey: 'k', ...(t.id.includes('set') ? { value: 'v' } : {}) }
        : { from: 'a', to: 'b', type: 'OWNS' };
      expect(t.schema.safeParse(valid).success).toBe(true);
      expect(t.schema.safeParse({ ...valid, extra: 1 }).success).toBe(false);
    }
  });

  it('takes relation properties of text, numbers and booleans only', () => {
    const { schema } = tool('graph.add_relation');
    const base = { from: 'a', to: 'b', type: 'OWNS' };
    expect(schema.safeParse({ ...base, properties: { s: 'x', n: 1, b: false } }).success).toBe(
      true,
    );
    expect(schema.safeParse({ ...base, properties: { o: { a: 1 } } }).success).toBe(false);
  });
});
