'use client';

// Tools and permissions: one row per service, a three-way control per effect
// (Off, Allow, Ask; Delete offers Off and Ask only). A row expands to per-tool
// overrides, where Default falls back to the service's setting.
import { useState } from 'react';
import { SegmentedControl } from '@ship-it-ui/ui';
import type {
  AgentDefinition,
  GrantPolicy,
  ServiceGrants,
  ToolEffect,
  ToolInfo,
} from '@/lib/agents-api';

type Grants = AgentDefinition['grants'];

const EFFECTS: ToolEffect[] = ['read', 'write', 'delete'];
const EFFECT_LABEL: Record<ToolEffect, string> = { read: 'Read', write: 'Write', delete: 'Delete' };
const POLICY_LABEL: Record<GrantPolicy, string> = { off: 'Off', allow: 'Allow', ask: 'Ask' };
const EFFECTIVE_LABEL: Record<GrantPolicy, string> = {
  off: 'Off',
  allow: 'Allowed',
  ask: 'Asks first',
};

const NO_GRANTS: ServiceGrants = { read: 'off', write: 'off', delete: 'off' };

function policyOptions(effect: ToolEffect) {
  const policies: GrantPolicy[] = effect === 'delete' ? ['off', 'ask'] : ['off', 'allow', 'ask'];
  return policies.map((p) => ({ value: p, label: POLICY_LABEL[p] }));
}

function servicePolicy(grants: Grants, service: string, effect: ToolEffect): GrantPolicy {
  return grants.services[service]?.[effect] ?? 'off';
}

export interface GrantsMatrixProps {
  grants: Grants;
  /** The tool catalog (GET /api/tools). */
  tools: ReadonlyArray<ToolInfo>;
  onChange(grants: Grants): void;
  disabled?: boolean;
}

export function GrantsMatrix({ grants, tools, onChange, disabled }: GrantsMatrixProps) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const services = [...new Set(tools.map((t) => t.service))].sort();

  const setService = (service: string, effect: ToolEffect, policy: GrantPolicy) =>
    onChange({
      ...grants,
      services: {
        ...grants.services,
        [service]: { ...NO_GRANTS, ...grants.services[service], [effect]: policy } as ServiceGrants,
      },
    });

  const setTool = (toolId: string, policy: GrantPolicy | 'default') => {
    const next = { ...grants.tools };
    if (policy === 'default') delete next[toolId];
    else next[toolId] = policy;
    onChange({ ...grants, tools: next });
  };

  const toggle = (service: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(service)) next.delete(service);
      else next.add(service);
      return next;
    });

  return (
    <div className="flex flex-col gap-2">
      <div className="border-border rounded-base divide-border divide-y border">
        {services.map((service) => {
          const serviceTools = tools.filter((t) => t.service === service);
          const expanded = open.has(service);
          return (
            <div key={service} className="flex flex-col">
              <div className="flex flex-wrap items-center gap-4 px-3 py-2">
                <button
                  type="button"
                  className="text-text flex min-w-40 items-center gap-2 text-left text-[13px] font-medium"
                  aria-expanded={expanded}
                  onClick={() => toggle(service)}
                >
                  <span aria-hidden>{expanded ? '▾' : '▸'}</span>
                  <span>{service}</span>
                  <span className="text-text-muted font-normal">
                    {serviceTools.length} {serviceTools.length === 1 ? 'tool' : 'tools'}
                  </span>
                </button>
                {EFFECTS.map((effect) =>
                  serviceTools.some((t) => t.effect === effect) ? (
                    <div key={effect} className="flex items-center gap-2 text-[12px]">
                      <span className="text-text-muted">{EFFECT_LABEL[effect]}</span>
                      <SegmentedControl
                        size="sm"
                        aria-label={`${service} ${effect}`}
                        options={policyOptions(effect)}
                        value={servicePolicy(grants, service, effect)}
                        onValueChange={(v) => setService(service, effect, v as GrantPolicy)}
                        disabled={disabled}
                      />
                    </div>
                  ) : null,
                )}
              </div>
              {expanded && (
                <ul className="bg-panel-2 m-0 flex list-none flex-col gap-2 px-3 py-2 pl-9">
                  {serviceTools.map((tool) => {
                    const override = grants.tools[tool.id];
                    const fallback = servicePolicy(grants, service, tool.effect);
                    return (
                      <li key={tool.id} className="flex flex-wrap items-center gap-3 text-[12px]">
                        <div className="flex min-w-64 flex-1 flex-col">
                          <span className="text-text font-mono">{tool.id}</span>
                          <span className="text-text-muted">{tool.description}</span>
                        </div>
                        <SegmentedControl
                          size="sm"
                          aria-label={tool.id}
                          options={[
                            { value: 'default', label: 'Default' },
                            ...policyOptions(tool.effect),
                          ]}
                          value={override ?? 'default'}
                          onValueChange={(v) => setTool(tool.id, v as GrantPolicy | 'default')}
                          disabled={disabled}
                        />
                        {override === undefined && (
                          <span className="text-text-muted">
                            {EFFECTIVE_LABEL[fallback]} (service default)
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          );
        })}
      </div>
      <p className="text-text-muted m-0 text-[12px]">
        Ask holds a call for a person to approve. Approvals are not available yet, so a tool set to
        Ask is not offered to the model for now.
      </p>
    </div>
  );
}
