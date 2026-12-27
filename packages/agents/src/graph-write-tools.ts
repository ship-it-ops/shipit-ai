// The graph's write tools, as an agent sees them: what each is called, what it
// does to the graph and what input it takes. The runner executes them through
// the API as the agent (packages/agent-runner/src/tools/graph-write-tools.ts);
// the API lists them in the tool catalog. The effect of each is what agent
// grants and the run's write policy are resolved against.
import { z } from 'zod';
import type { ToolDescriptor } from './tools.js';

const id = z.string().min(1).max(500);
const key = z.string().min(1).max(200);

const setProperty = z
  .object({
    entityId: id.describe('The id of the node to change.'),
    propertyKey: key.describe('The property to set.'),
    value: z.string().min(1).max(10_000).describe('The new value, as text.'),
    evidence: z
      .string()
      .max(2_000)
      .optional()
      .describe('Why this value is right: where you saw it.'),
  })
  .strict();

const revertProperty = z
  .object({
    entityId: id.describe('The id of the node.'),
    propertyKey: key.describe('The property whose value this agent set earlier.'),
  })
  .strict();

const addRelation = z
  .object({
    from: id.describe('The id of the node the relation starts at.'),
    to: id.describe('The id of the node the relation ends at.'),
    type: key.describe('The relation type, e.g. OWNS.'),
    properties: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .optional()
      .describe('Properties of the relation.'),
  })
  .strict();

const removeRelation = z
  .object({
    from: id.describe('The id of the node the relation starts at.'),
    to: id.describe('The id of the node the relation ends at.'),
    type: key.describe('The relation type.'),
  })
  .strict();

function describeTool(
  name: string,
  effect: 'write' | 'delete',
  description: string,
  schema: z.ZodObject,
): ToolDescriptor & { schema: z.ZodObject } {
  const { $schema: _ignored, ...inputSchema } = z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  return {
    id: `graph.${name}`,
    service: 'graph',
    effect,
    description,
    inputSchema,
    source: 'builtin',
    effectConfirmed: true,
    enabled: true,
    schema,
  };
}

export const GRAPH_WRITE_TOOLS: ReadonlyArray<ToolDescriptor & { schema: z.ZodObject }> = [
  describeTool(
    'set_property',
    'write',
    "Sets a property on a node as this agent's own claim. It is recorded with its evidence and can be reverted.",
    setProperty,
  ),
  describeTool(
    'revert_property',
    'write',
    "Withdraws this agent's own claim on a property, so the value goes back to what the graph held without it.",
    revertProperty,
  ),
  describeTool(
    'add_relation',
    'write',
    'Adds a relation between two nodes as this agent. Relations the agent adds can be removed by it.',
    addRelation,
  ),
  describeTool(
    'remove_relation',
    'delete',
    'Removes a relation this agent added. A relation from a connector or a person is not touched.',
    removeRelation,
  ),
];
