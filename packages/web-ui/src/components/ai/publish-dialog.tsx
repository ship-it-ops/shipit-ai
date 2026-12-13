'use client';

// Publishing is explicit: it shows what changes against the published
// version, then makes the draft the version runs and triggers use.
import { useState } from 'react';
import { Button, Dialog, Field, Input } from '@ship-it-ui/ui';
import type { AgentDefinition, AgentVersion } from '@/lib/agents-api';
import { definitionDiff } from '@/lib/definition-diff';

export interface PublishDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  /** The version runs use now; null before the first publish. */
  published: AgentVersion | null;
  /** The saved draft. */
  draft: AgentDefinition;
  pending: boolean;
  onConfirm(note: string): void;
}

function clip(text: string): string {
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

export function PublishDialog({
  open,
  onOpenChange,
  published,
  draft,
  pending,
  onConfirm,
}: PublishDialogProps) {
  const [note, setNote] = useState('');
  const changes = definitionDiff(published?.definition ?? null, draft);
  const next = (published?.version ?? 0) + 1;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Publish v${next}`}
      description={
        published
          ? `Compared with v${published.version}, the version runs use now.`
          : 'First version: runs will use this definition.'
      }
      width={680}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            size="sm"
            loading={pending}
            disabled={pending || (published !== null && changes.length === 0)}
            onClick={() => onConfirm(note)}
          >
            {`Publish v${next}`}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        {published !== null && changes.length === 0 ? (
          <p className="text-text-muted m-0 text-[13px]">
            The draft is the same as v{published.version}.
          </p>
        ) : (
          <div className="max-h-80 overflow-auto">
            <table className="w-full border-collapse text-[12px]">
              <thead>
                <tr className="text-text-muted text-left">
                  <th className="py-1 pr-3 font-medium">Field</th>
                  <th className="py-1 pr-3 font-medium">
                    {published ? `v${published.version}` : 'Before'}
                  </th>
                  <th className="py-1 font-medium">Draft</th>
                </tr>
              </thead>
              <tbody>
                {changes.map((c) => (
                  <tr key={c.field} className="border-border border-t align-top">
                    <th scope="row" className="text-text py-1 pr-3 text-left font-medium">
                      {c.field}
                    </th>
                    <td className="text-text-muted py-1 pr-3 font-mono whitespace-pre-wrap">
                      {clip(c.before)}
                    </td>
                    <td className="text-text py-1 font-mono whitespace-pre-wrap">
                      {clip(c.after)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Field label="Note (optional)" hint="Shown in the version history.">
          {(p) => (
            <Input {...p} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
          )}
        </Field>
      </div>
    </Dialog>
  );
}
