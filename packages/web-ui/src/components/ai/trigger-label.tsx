// What started a run, in words.

const LABELS: Record<string, string> = {
  manual: 'Run by hand',
  api: 'API',
  schedule: 'Schedule',
  webhook: 'Webhook',
  run_completed: 'After another run',
};

/** 'Run by hand', 'API', 'Schedule', 'Webhook', 'After another run'; any other kind as it is. */
export function triggerLabel(kind: string): string {
  return LABELS[kind] ?? kind;
}

/** Whether a person started the run; `triggeredBy` of any other names a trigger. */
export function startedByPerson(kind: string): boolean {
  return kind === 'manual' || kind === 'api';
}

/** A runs table's "Started by" cell. */
export function StartedBy({ run }: { run: { triggerKind: string; triggeredBy: string } }) {
  return (
    <div className="flex flex-col">
      <span>{triggerLabel(run.triggerKind)}</span>
      {startedByPerson(run.triggerKind) && (
        <span className="text-text-muted text-[12px]">{run.triggeredBy}</span>
      )}
    </div>
  );
}
