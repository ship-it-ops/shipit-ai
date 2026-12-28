'use client';

// Approve or deny the tool call a pending approval is for. Denying can carry a
// reason, which the agent is told. Used inside a transcript card and (Activity's
// Approvals tab) beside an approval's summary.
import { useState } from 'react';
import { Banner, Button, Field, Textarea } from '@ship-it-ui/ui';
import { AgentApiError, decideApproval } from '@/lib/agents-api';

const REASON_LIMIT = 500;

export interface ApprovalActionsProps {
  approvalId: string;
  /** The decision was stored, or turned out to be already settled: reload. */
  onDecided: () => void;
}

export function ApprovalActions({ approvalId, onDecided }: ApprovalActionsProps) {
  const [denying, setDenying] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  // Once a decision is stored (or found already settled) the buttons stay off
  // until the transcript reloads and the card is gone.
  const [settled, setSettled] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const decide = async (decision: 'approve' | 'deny') => {
    setBusy(true);
    setError(null);
    try {
      if (decision === 'deny') {
        await decideApproval(approvalId, 'deny', reason.trim() === '' ? undefined : reason.trim());
      } else {
        await decideApproval(approvalId, 'approve');
      }
      setSettled(true);
      onDecided();
    } catch (err) {
      if (err instanceof AgentApiError && err.status === 409) {
        setError('Someone already decided this, or it expired.');
        setSettled(true);
        onDecided();
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      {denying ? (
        <>
          <Field label="Reason (optional)">
            {(p) => (
              <Textarea
                {...p}
                value={reason}
                maxLength={REASON_LIMIT}
                rows={2}
                onChange={(event) => setReason(event.target.value)}
              />
            )}
          </Field>
          <div className="flex gap-2">
            <Button
              variant="destructive"
              size="sm"
              disabled={busy || settled}
              onClick={() => void decide('deny')}
            >
              Deny
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy || settled}
              onClick={() => setDenying(false)}
            >
              Cancel
            </Button>
          </div>
        </>
      ) : (
        <div className="flex gap-2">
          <Button size="sm" disabled={busy || settled} onClick={() => void decide('approve')}>
            Approve
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy || settled}
            onClick={() => setDenying(true)}
          >
            Deny
          </Button>
        </div>
      )}
      {error && (
        <Banner tone="warn">
          <span className="min-w-0 [overflow-wrap:anywhere]">{error}</span>
        </Banner>
      )}
    </div>
  );
}
