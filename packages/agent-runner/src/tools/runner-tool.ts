import type { ToolDescriptor } from '@shipit-ai/agents';

export type ParseResult =
  { ok: true; value: Record<string, unknown> } | { ok: false; message: string };

/** What the loop tells a tool about the call it is running. */
export interface ToolContext {
  runId: string;
  agentId: string;
  /** Aborts when the run is cancelled or its lease is lost. */
  signal: AbortSignal;
}

/** A tool the runner can offer a model: what it is, how to check input, how to run it. */
export interface RunnerTool {
  descriptor: ToolDescriptor;
  /** Validates the model's input and fills defaults. A failure goes back to the model. */
  parse(input: unknown): ParseResult;
  /**
   * Runs the tool on parsed input. A tool-level failure the model should see
   * (unknown node, guardrail) is returned as data; a throw means the tool
   * itself broke and is recorded as a failed call.
   */
  execute(input: Record<string, unknown>, context: ToolContext): Promise<unknown>;
}
