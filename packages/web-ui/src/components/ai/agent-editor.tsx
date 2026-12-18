'use client';

// The agent editor (/ai/agents/new, /ai/agents/[id]). Saves are drafts,
// guarded by the agent's revision (If-Match): a save over someone else's is
// refused and offers a reload. Publishing is explicit and shows what changes.
import { useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import {
  Badge,
  Banner,
  Button,
  Dialog,
  EmptyState,
  Spinner,
  Tab,
  Tabs,
  TabsContent,
  TabsList,
} from '@ship-it-ui/ui';
import { IconGlyph } from '@ship-it-ui/icons';
import {
  AgentApiError,
  archiveAgent,
  createAgent,
  publishAgent,
  updateAgent,
  type Agent,
  type ModelInfo,
  type ToolInfo,
} from '@/lib/agents-api';
import { hasCapability, useCurrentUser } from '@/lib/current-user';
import { useAgent, useAgentVersions, useModels, useTools } from '@/lib/hooks/use-agents';
import { AgentForm, newAgentValue, type AgentFormValue } from './agent-form';
import { AgentRuns, AgentVersions } from './agent-tabs';
import { AgentTriggers } from './agent-triggers';
import { PublishDialog } from './publish-dialog';

function formValueOf(agent: Agent): AgentFormValue {
  return {
    slug: agent.slug,
    name: agent.name,
    description: agent.description,
    enabled: agent.enabled,
    definition: agent.draftDefinition,
  };
}

// Key order differs between what the server sends and what the form builds.
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : v,
  );
}

type Notice = { tone: 'ok' | 'err' | 'warn'; text: string } | null;

export function AgentEditor({
  agentId,
  aside,
}: {
  agentId: string | null;
  aside?: (agent: Agent) => ReactNode;
}) {
  const models = useModels();
  const tools = useTools();
  const agent = useAgent(agentId);
  // Bumped by Reload so the form starts over from the server's copy.
  const [loadKey, setLoadKey] = useState(0);

  if (models.isPending || tools.isPending || (agentId !== null && agent.isPending)) {
    return (
      <div className="grid place-items-center p-12">
        <Spinner label="Loading agent" />
      </div>
    );
  }
  if (agent.isError) {
    const notFound = agent.error instanceof AgentApiError && agent.error.status === 404;
    return (
      <div className="mx-auto max-w-2xl p-6">
        <EmptyState
          titleAs="h1"
          icon={<IconGlyph name="bot" />}
          title={notFound ? 'Agent not found' : 'Could not load the agent'}
          description={notFound ? 'It may have been archived.' : agent.error.message}
        />
      </div>
    );
  }
  if (models.isError || tools.isError) {
    return (
      <div className="mx-auto max-w-2xl p-6">
        <Banner tone="err">{(models.error ?? tools.error)?.message}</Banner>
      </div>
    );
  }
  return (
    <EditorBody
      key={`${agentId ?? 'new'}:${loadKey}`}
      agent={agent.data ?? null}
      defaultModel={models.data.defaultModel}
      models={models.data.models}
      tools={tools.data}
      aside={aside}
      onReload={async () => {
        await agent.refetch();
        setLoadKey((k) => k + 1);
      }}
    />
  );
}

function EditorBody({
  agent,
  defaultModel,
  models,
  tools,
  aside,
  onReload,
}: {
  agent: Agent | null;
  defaultModel: string;
  models: ReadonlyArray<ModelInfo>;
  tools: ReadonlyArray<ToolInfo>;
  aside?: (agent: Agent) => ReactNode;
  onReload(): Promise<void>;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const canWrite = hasCapability(useCurrentUser(), 'agents:write');

  const [base, setBase] = useState<Agent | null>(agent);
  const [value, setValue] = useState<AgentFormValue>(
    agent ? formValueOf(agent) : newAgentValue(defaultModel),
  );
  const [issues, setIssues] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<Notice>(null);
  const [conflict, setConflict] = useState<number | null>(null);
  const [busy, setBusy] = useState<'save' | 'publish' | 'archive' | null>(null);
  const [publishOpen, setPublishOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const versions = useAgentVersions(base?.id ?? null);

  const dirty = base === null || stable(formValueOf(base)) !== stable(value);
  const published = versions.data?.find((v) => v.version === base?.publishedVersion) ?? null;

  const saved = (next: Agent, text: string) => {
    setBase(next);
    setValue(formValueOf(next));
    setIssues({});
    setConflict(null);
    setNotice({ tone: 'ok', text });
    queryClient.setQueryData(['agents', 'detail', next.id], next);
    void queryClient.invalidateQueries({ queryKey: ['agents', 'list'] });
  };

  const failed = (err: unknown) => {
    if (err instanceof AgentApiError && err.code === 'VERSION_CONFLICT') {
      setConflict(err.serverRevision ?? null);
      setNotice(null);
      return;
    }
    if (err instanceof AgentApiError && err.issues) {
      setIssues(
        Object.fromEntries(
          err.issues.map((i) => [
            i.path.startsWith('definition.grants') ? 'definition.grants' : i.path,
            i.message,
          ]),
        ),
      );
    }
    setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) });
  };

  const save = async () => {
    setBusy('save');
    try {
      if (base === null) {
        const created = await createAgent({
          slug: value.slug,
          name: value.name,
          description: value.description,
          definition: value.definition,
        });
        queryClient.setQueryData(['agents', 'detail', created.id], created);
        void queryClient.invalidateQueries({ queryKey: ['agents', 'list'] });
        router.replace(`/ai/agents/${created.id}`);
        return;
      }
      const next = await updateAgent(base.id, base.revision, {
        name: value.name,
        description: value.description,
        enabled: value.enabled,
        definition: value.definition,
      });
      saved(next, 'Draft saved.');
    } catch (err) {
      failed(err);
    } finally {
      setBusy(null);
    }
  };

  const publish = async (note: string) => {
    if (!base) return;
    setBusy('publish');
    try {
      const result = await publishAgent(base.id, base.revision, note.trim() || undefined);
      setPublishOpen(false);
      saved(result.agent, `Published v${result.version.version}.`);
      void queryClient.invalidateQueries({ queryKey: ['agents', 'versions', base.id] });
    } catch (err) {
      setPublishOpen(false);
      failed(err);
    } finally {
      setBusy(null);
    }
  };

  const archive = async () => {
    if (!base) return;
    setBusy('archive');
    try {
      await archiveAgent(base.id, base.revision);
      void queryClient.invalidateQueries({ queryKey: ['agents', 'list'] });
      router.push('/ai/agents');
    } catch (err) {
      setArchiveOpen(false);
      failed(err);
    } finally {
      setBusy(null);
    }
  };

  const form = (
    <AgentForm
      value={value}
      onChange={(next) => {
        setValue(next);
        // Validation messages describe what was last sent, not what is typed now.
        setIssues({});
        setNotice((current) => (current?.tone === 'err' ? null : current));
      }}
      models={models}
      tools={tools}
      isNew={base === null}
      readOnly={!canWrite}
      issues={issues}
    />
  );

  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-4 p-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-text m-0 flex items-center gap-2 text-[22px] font-semibold tracking-tight">
            {base ? base.name : 'New agent'}
            {base?.builtin && (
              <Badge variant="accent" size="sm">
                Built-in
              </Badge>
            )}
          </h1>
          <p className="text-text-muted m-0 flex items-center gap-2 text-[12px]">
            {base === null
              ? 'Create the agent, then test and publish it.'
              : base.publishedVersion === null
                ? 'Not published: only test runs can use it.'
                : `Runs use v${base.publishedVersion}.`}
            {base !== null && dirty && (
              <Badge variant="warn" size="sm">
                Unsaved changes
              </Badge>
            )}
          </p>
        </div>
        {canWrite && (
          <div className="flex items-center gap-2">
            {base !== null && !base.builtin && (
              <Button variant="ghost" size="sm" onClick={() => setArchiveOpen(true)}>
                Archive…
              </Button>
            )}
            {base !== null && (
              <Button
                variant="outline"
                size="sm"
                disabled={
                  dirty || busy !== null || (base.publishedVersion !== null && !versions.data)
                }
                title={dirty ? 'Save your changes before publishing' : undefined}
                onClick={() => setPublishOpen(true)}
              >
                Publish…
              </Button>
            )}
            <Button
              size="sm"
              loading={busy === 'save'}
              disabled={!dirty || busy !== null}
              onClick={() => void save()}
            >
              {base === null ? 'Create agent' : 'Save draft'}
            </Button>
          </div>
        )}
      </header>

      {conflict !== null && (
        <Banner
          tone="warn"
          icon={<IconGlyph name="warn" />}
          action={
            <Button size="sm" variant="outline" onClick={() => void onReload()}>
              Reload
            </Button>
          }
        >
          Someone else saved this agent since you opened it
          {conflict ? ` (it is now at revision ${conflict})` : ''}. Reload to see their version;
          your unsaved changes will be lost.
        </Banner>
      )}
      {notice && (
        <Banner tone={notice.tone}>
          <span className="min-w-0 [overflow-wrap:anywhere]">{notice.text}</span>
        </Banner>
      )}

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_420px]">
        <div className="min-w-0">
          {base === null ? (
            form
          ) : (
            <Tabs defaultValue="definition" variant="pill">
              <TabsList className="w-fit">
                <Tab value="definition">Definition</Tab>
                {canWrite && <Tab value="triggers">Triggers</Tab>}
                <Tab value="runs">Runs</Tab>
                <Tab value="versions">Versions</Tab>
              </TabsList>
              <TabsContent value="definition" className="mt-4">
                {form}
              </TabsContent>
              {canWrite && (
                <TabsContent value="triggers" className="mt-4">
                  <AgentTriggers agent={base} />
                </TabsContent>
              )}
              <TabsContent value="runs" className="mt-4">
                <AgentRuns agentId={base.id} />
              </TabsContent>
              <TabsContent value="versions" className="mt-4">
                <AgentVersions agentId={base.id} publishedVersion={base.publishedVersion} />
              </TabsContent>
            </Tabs>
          )}
        </div>
        {base !== null && aside && (
          // Stays in view while the form scrolls, so a change can be tried at once.
          <aside className="min-w-0 xl:sticky xl:top-4 xl:self-start">{aside(base)}</aside>
        )}
      </div>

      {base !== null && publishOpen && (
        <PublishDialog
          open
          onOpenChange={setPublishOpen}
          published={published}
          draft={base.draftDefinition}
          pending={busy === 'publish'}
          onConfirm={(note) => void publish(note)}
        />
      )}
      {base !== null && (
        <Dialog
          open={archiveOpen}
          onOpenChange={setArchiveOpen}
          title={`Archive ${base.name}?`}
          description="It stops running and leaves the agent list. Its runs and versions are kept."
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setArchiveOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="sm"
                loading={busy === 'archive'}
                onClick={() => void archive()}
              >
                Archive agent
              </Button>
            </div>
          }
        />
      )}
    </div>
  );
}
