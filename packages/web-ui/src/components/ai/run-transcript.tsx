'use client';

// A run's conversation: questions, then for each answer its reasoning, tool
// calls and text. `compact` suits chat (Ask, the test panel); `full` is the
// run view's audit detail, with each call's service, effect, policy, decision
// and its input and output.
import { CopilotMessage, ReasoningBlock, ReasoningStep, ToolCallCard } from '@ship-it-ui/shipit';
import type { ToolCallStatus } from '@/lib/agents-api';
import type { TranscriptItem, TranscriptToolCall } from '@/lib/transcript';
import { AnswerText } from './answer-text';

const STATUS_LABEL: Record<ToolCallStatus, string> = {
  pending: 'waiting for approval',
  executing: 'running',
  succeeded: 'done',
  failed: 'failed',
  denied: 'denied',
  expired: 'expired',
  outcome_unknown: 'outcome unknown',
};

function statusText(call: TranscriptToolCall): string {
  const label = STATUS_LABEL[call.status];
  return call.durationMs === undefined ? label : `${label} · ${call.durationMs} ms`;
}

function json(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2);
}

function CallBody({ call, detail }: { call: TranscriptToolCall; detail: 'compact' | 'full' }) {
  const input = json(call.input);
  if (detail === 'compact') {
    return input && input !== '{}' ? <span className="font-mono text-[12px]">{input}</span> : null;
  }
  const record = call.record;
  return (
    <div className="flex flex-col gap-2 text-[12px]">
      {record && (
        <p className="text-text-muted m-0">
          {record.service ?? 'unknown service'} · {record.effect ?? 'unknown effect'} · policy{' '}
          {record.policy} · decision {record.decision}
          {record.outputTruncated ? ' · output truncated' : ''}
        </p>
      )}
      <details>
        <summary className="cursor-pointer">Input</summary>
        <pre className="bg-panel-2 m-0 mt-1 overflow-x-auto rounded p-2 font-mono">{input}</pre>
      </details>
      {call.output !== undefined && (
        <details>
          <summary className="cursor-pointer">Output</summary>
          <pre className="bg-panel-2 m-0 mt-1 max-h-80 overflow-auto rounded p-2 font-mono">
            {json(call.output)}
          </pre>
        </details>
      )}
    </div>
  );
}

export interface RunTranscriptProps {
  items: TranscriptItem[];
  detail?: 'compact' | 'full';
  /** The run is still working on its last turn. */
  streaming?: boolean;
  /** Initials for the person's turns. */
  userInitial?: string;
  emptyText?: string;
}

export function RunTranscript({
  items,
  detail = 'compact',
  streaming = false,
  userInitial = 'Y',
  emptyText,
}: RunTranscriptProps) {
  if (items.length === 0) {
    return emptyText ? <p className="text-text-muted m-0 text-[13px]">{emptyText}</p> : null;
  }
  return (
    <div className="flex flex-col gap-4">
      {items.map((item, i) => {
        if (item.kind === 'user') {
          return (
            <CopilotMessage key={item.seq} role="user" avatar={userInitial}>
              <span className="whitespace-pre-wrap">{item.text}</span>
            </CopilotMessage>
          );
        }
        const last = i === items.length - 1;
        return (
          <CopilotMessage
            key={item.seq}
            role="assistant"
            streaming={streaming && last && item.text === ''}
          >
            <div className="flex flex-col gap-3">
              {item.reasoning.length > 0 && (
                <ReasoningBlock stepCount={item.reasoning.length}>
                  {item.reasoning.map((text, n) => (
                    <ReasoningStep key={n} step={n + 1}>
                      {text}
                    </ReasoningStep>
                  ))}
                </ReasoningBlock>
              )}
              {item.toolCalls.map((call) => (
                <ToolCallCard
                  key={call.callId}
                  name={call.toolId}
                  status={statusText(call)}
                  running={call.status === 'executing' || call.status === 'pending'}
                >
                  <CallBody call={call} detail={detail} />
                </ToolCallCard>
              ))}
              {item.text && <AnswerText text={item.text} />}
            </div>
          </CopilotMessage>
        );
      })}
    </div>
  );
}
