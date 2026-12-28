'use client';

// A run's conversation: questions, then for each answer its reasoning, tool
// calls and text. `compact` suits chat (Ask, the test panel); `full` is the
// run view's audit detail, with each call's service, effect, policy, decision,
// who approved or denied it, and its input and output.
import { CopilotMessage, ReasoningBlock, ReasoningStep, ToolCallCard } from '@ship-it-ui/shipit';
import type { ToolCallApproval, ToolCallStatus } from '@/lib/agents-api';
import type { TranscriptItem, TranscriptToolCall } from '@/lib/transcript';
import { AnswerText } from './answer-text';
import { ApprovalActions } from './approval-actions';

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

/** Who decided a call that asked a person; nothing while it still waits. */
function decisionText(approval: ToolCallApproval): string | null {
  const who = approval.decidedBy ?? 'unknown';
  switch (approval.status) {
    case 'approved':
      return `Approved by ${who}`;
    case 'denied':
      return `Denied by ${who}${approval.reason ? `: ${approval.reason}` : ''}`;
    case 'expired':
      return 'Expired';
    default:
      return null;
  }
}

function Decision({ approval }: { approval: ToolCallApproval }) {
  const text = decisionText(approval);
  if (!text) return null;
  return (
    <p className="m-0">
      {text}
      {approval.status !== 'expired' && approval.decidedAt && (
        <>
          {' · '}
          <time dateTime={approval.decidedAt} className="text-text-muted">
            {new Date(approval.decidedAt).toLocaleString()}
          </time>
        </>
      )}
    </p>
  );
}

function Approval({
  call,
  canDecide,
  onDecided,
}: {
  call: TranscriptToolCall;
  canDecide: boolean;
  onDecided?: () => void;
}) {
  const approvalId = waitsForApproval(call) ? call.record?.approvalId : null;
  if (!approvalId) return null;
  return canDecide ? (
    <ApprovalActions approvalId={approvalId} onDecided={() => onDecided?.()} />
  ) : (
    <p className="text-text-muted m-0 text-[12px]">
      Waiting for an admin or the agent’s author to approve.
    </p>
  );
}

function waitsForApproval(call: TranscriptToolCall): boolean {
  return call.status === 'pending' && !!call.record?.approvalId;
}

function hasCompactInput(call: TranscriptToolCall): boolean {
  const input = json(call.input);
  return input !== '' && input !== '{}';
}

// ToolCallCard draws a body box for any child it is given, even one that
// renders nothing, so a compact call with nothing to show gets no child.
function hasBody(call: TranscriptToolCall, detail: 'compact' | 'full'): boolean {
  return detail === 'full' || hasCompactInput(call) || waitsForApproval(call);
}

function CallBody({
  call,
  detail,
  canDecide,
  onDecided,
}: {
  call: TranscriptToolCall;
  detail: 'compact' | 'full';
  canDecide: boolean;
  onDecided?: () => void;
}) {
  const input = json(call.input);
  const approval = <Approval call={call} canDecide={canDecide} onDecided={onDecided} />;
  if (detail === 'compact') {
    const hasInput = hasCompactInput(call);
    return (
      <div className="flex flex-col gap-2">
        {hasInput && <span className="font-mono text-[12px]">{input}</span>}
        {approval}
      </div>
    );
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
      {record?.approval && <Decision approval={record.approval} />}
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
      {approval}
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
  /** The person may approve or deny a call that waits for approval. */
  canDecide?: boolean;
  /** A decision was made; reload the transcript, the run and the approvals. */
  onDecided?: () => void;
}

export function RunTranscript({
  items,
  detail = 'compact',
  streaming = false,
  userInitial = 'Y',
  emptyText,
  canDecide = false,
  onDecided,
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
                  {hasBody(call, detail) ? (
                    <CallBody
                      call={call}
                      detail={detail}
                      canDecide={canDecide}
                      onDecided={onDecided}
                    />
                  ) : null}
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
