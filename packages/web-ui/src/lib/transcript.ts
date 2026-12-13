// Turns a run's stored transcript (one message per model turn and tool round)
// into what the UI shows: a user turn per question, and one assistant turn per
// answer with its reasoning, its tool calls (each paired with its result) and
// its final text.
import type {
  RunMessage,
  ToolCall,
  ToolCallPart,
  ToolCallStatus,
  ToolResultPart,
  TranscriptMessage,
  TranscriptPart,
} from './agents-api';

export interface TranscriptToolCall {
  callId: string;
  toolId: string;
  input: unknown;
  status: ToolCallStatus;
  /** The tool's result (or error text), once there is one. */
  output?: unknown;
  /** The audit record, when the caller loaded them. */
  record?: ToolCall;
  durationMs?: number;
}

export type TranscriptItem =
  | { kind: 'user'; seq: number; text: string }
  | {
      kind: 'assistant';
      seq: number;
      reasoning: string[];
      toolCalls: TranscriptToolCall[];
      text: string;
    };

/** `graph__find_owners` → `graph.find_owners` (the runner's naming, reversed). */
export function toolIdFromModelName(name: string): string {
  return name.includes('__') ? name.replace('__', '.') : name;
}

// The runner's last-step note asks the model for an answer; it is not the person.
function isRunnerNote(message: TranscriptMessage): boolean {
  const shipit = message.providerOptions?.shipit as { kind?: string } | undefined;
  return shipit?.kind === 'step-limit-note';
}

function parts(message: TranscriptMessage): TranscriptPart[] {
  return typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : message.content;
}

function textOf(message: TranscriptMessage): string {
  return parts(message)
    .filter((p): p is Extract<TranscriptPart, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
}

// The runner stores every result as `json` and reports a failed call as
// `{ error: { code, message } }` (agent-runner/src/model/messages.ts); the AI
// SDK's own error shapes are `error-text` and `error-json`.
function isErrorOutput(output: ToolResultPart['output']): boolean {
  if (output.type === 'error-text' || output.type === 'error-json') return true;
  if (output.type !== 'json' || typeof output.value !== 'object' || output.value === null) {
    return false;
  }
  const error = (output.value as { error?: unknown }).error;
  return typeof error === 'object' && error !== null && 'code' in error;
}

function durationOf(record: ToolCall): number | undefined {
  if (!record.startedAt || !record.finishedAt) return undefined;
  return Date.parse(record.finishedAt) - Date.parse(record.startedAt);
}

export function buildTranscript(
  messages: RunMessage[],
  records: ToolCall[] = [],
): TranscriptItem[] {
  const byCallId = new Map(records.map((r) => [r.callId, r]));
  const items: TranscriptItem[] = [];
  const calls = new Map<string, TranscriptToolCall>();
  let turn: Extract<TranscriptItem, { kind: 'assistant' }> | null = null;

  for (const { seq, content: message } of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'user') {
      if (isRunnerNote(message)) continue;
      items.push({ kind: 'user', seq, text: textOf(message) });
      turn = null;
      continue;
    }
    if (message.role === 'assistant') {
      if (!turn) {
        turn = { kind: 'assistant', seq, reasoning: [], toolCalls: [], text: '' };
        items.push(turn);
      }
      for (const part of parts(message)) {
        if (part.type === 'reasoning' && part.text.trim()) turn.reasoning.push(part.text);
        if (part.type === 'text' && part.text.trim()) {
          turn.text = turn.text ? `${turn.text}\n\n${part.text}` : part.text;
        }
        if (part.type === 'tool-call') {
          const call = toCall(part, byCallId.get(part.toolCallId));
          calls.set(part.toolCallId, call);
          turn.toolCalls.push(call);
        }
      }
      continue;
    }
    // role === 'tool': results for calls made earlier in this turn.
    for (const part of parts(message)) {
      if (part.type !== 'tool-result') continue;
      const call = calls.get(part.toolCallId);
      if (!call) continue;
      call.output = part.output.value;
      if (!call.record) call.status = isErrorOutput(part.output) ? 'failed' : 'succeeded';
    }
  }
  return items;
}

function toCall(part: ToolCallPart, record: ToolCall | undefined): TranscriptToolCall {
  return {
    callId: part.toolCallId,
    toolId: record?.toolId ?? toolIdFromModelName(part.toolName),
    input: part.input,
    status: record?.status ?? 'executing',
    record,
    durationMs: record ? durationOf(record) : undefined,
  };
}

/** Adds `incoming` to `current`, in sequence order, without duplicates. */
export function mergeMessages(current: RunMessage[], incoming: RunMessage[]): RunMessage[] {
  const bySeq = new Map(current.map((m) => [m.seq, m]));
  for (const m of incoming) bySeq.set(m.seq, m);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}
